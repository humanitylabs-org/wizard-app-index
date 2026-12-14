import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { check, passed, failures, composeRisks, TINFOIL_RULE, tinfoilDirectProblems } from "../src/checker.js";
import { parseRepo, parseRefs, safePath } from "../src/github.js";

const dirReader = (root) => async (p) => {
  const s = safePath(p);
  if (!s) return null;
  try {
    return await readFile(join(root, s), "utf8");
  } catch {
    return null;
  }
};
const memReader = (files) => async (p) => files[p] ?? null;

const FIXTURE = process.env.WIZARD_APP_FIXTURE; // e.g. a local defleur-video checkout

test("a real app repo passes (set WIZARD_APP_FIXTURE)", { skip: !FIXTURE }, async () => {
  const r = await check(dirReader(FIXTURE));
  assert.ok(passed(r.results), failures(r.results).join("; "));
});

const base = {
  "wizard.md": `---\nwizard: 0.2\nid: hello\nname: Hello\ntype: service\nversion: 0.1.0\nsummary: Says hello.\nlicense: MIT\nsource: https://github.com/a/b\nruntime:\n  kind: runtipi\n  config: runtipi/config.json\n  compose: runtipi/docker-compose.yml\nmcp:\n  path: /mcp\n  port: 8799\nskill: SKILL.md\nprovides: [diagnostics]\n---\n\n# Hello\n`,
  "runtipi/config.json": JSON.stringify({ id: "hello", supported_architectures: ["amd64"] }),
  "runtipi/docker-compose.yml": "services:\n  hello:\n    image: x\n    cap_drop: [ALL]\n",
  "SKILL.md": "---\nname: hello\ndescription: say hello\n---\n",
};

test("spoken launch names have bounded strict validation", async () => {
  for (const names of [[], ["Reading Room"], Array(8).fill("😀".repeat(40))]) {
    const files = {...base, "wizard.md": base["wizard.md"].replace("id: hello", "id: hello\nvoice_names: " + JSON.stringify(names))};
    const r = await check(memReader(files));
    assert.ok(passed(r.results), failures(r.results).join("; "));
  }
  for (const names of [null, "reader", {}, [true], [1], [""], [" "], ["x".repeat(41)], Array(9).fill("x"), ["a\nb"]]) {
    const files = {...base, "wizard.md": base["wizard.md"].replace("id: hello", "id: hello\nvoice_names: " + JSON.stringify(names))};
    assert.match(failures((await check(memReader(files))).results).join(), /voice_names valid/);
  }
});

test("whats_new is optional and one line of 1-140 characters", async () => {
  const plain = await check(memReader(base));
  assert.ok(!plain.results.some(r => r.rule.includes("whats_new")), "absent adds no rule");
  for (const v of ["Replies stay in their thread.", "x".repeat(140), "😀".repeat(140)]) {
    const files = {...base, "wizard.md": base["wizard.md"].replace("id: hello", "id: hello\nwhats_new: " + JSON.stringify(v))};
    const r = await check(memReader(files));
    assert.ok(passed(r.results), failures(r.results).join("; "));
  }
  for (const v of [null, "", " ", "x".repeat(141), "a\nb", "a\tb", 3, ["a"], {}]) {
    const files = {...base, "wizard.md": base["wizard.md"].replace("id: hello", "id: hello\nwhats_new: " + JSON.stringify(v))};
    assert.match(failures((await check(memReader(files))).results).join(), /whats_new is one line/);
  }
});

test("permissions is optional and only geolocation (wizard-os#731)", async () => {
  const plain = await check(memReader(base));
  assert.ok(!plain.results.some(r => r.rule.includes("permission")), "absent adds no rule");
  const withLine = (v) => ({...base, "wizard.md": base["wizard.md"].replace("id: hello", "id: hello\npermissions: " + JSON.stringify(v))});
  for (const v of [["geolocation"], []]) {
    const r = await check(memReader(withLine(v)));
    assert.ok(passed(r.results), failures(r.results).join("; "));
  }
  for (const v of [["camera"], ["geolocation", "microphone"], ["Geolocation"], "geolocation", ["geolocation", "geolocation"], null, {}, [1]]) {
    assert.match(failures((await check(memReader(withLine(v)))).results).join(), /permissions are known/, JSON.stringify(v));
  }
});

test("needs accepts WAM capabilities and app IDs, not aliases or self declarations", async () => {
  for (const [need, accepted] of [
    ["speech-to-text-engine", true], ["connection-router", true], ["wizard-voice-service", true],
    ["home-network", true], ["credentials:test", true], ["accounts", false],
    ["agent-history", false], ["wizard-agent-history", false], ["invented-engine", false],
  ]) {
    const files = {...base, "wizard.md": base["wizard.md"].replace("provides: [diagnostics]", `provides: [${need}]\nneeds: [${need}]`)};
    const r = await check(memReader(files));
    assert.equal(r.results.find(r => r.rule === "needs known").ok, accepted, need);
  }
});

test("minimal app passes", async () => {
  const r = await check(memReader(base));
  assert.ok(passed(r.results), failures(r.results).join("; "));
  assert.equal(r.data.id, "hello");
});

test("missing wizard.md, skill, or mcp fails", async () => {
  assert.ok(!passed((await check(memReader({}))).results));
  const noSkill = { ...base, "SKILL.md": undefined };
  assert.match(failures((await check(memReader(noSkill))).results).join(), /skill/);
  const noMcp = { ...base, "wizard.md": base["wizard.md"].replace(/mcp:\n  path: \/mcp\n  port: 8799\n/, "") };
  assert.match(failures((await check(memReader(noMcp))).results).join(), /mcp/);
});

test("config id must match wizard id", async () => {
  const r = await check(memReader({ ...base, "runtipi/config.json": JSON.stringify({ id: "other" }) }));
  assert.match(failures(r.results).join(), /config id/);
});

test("host-level container access is refused", async () => {
  for (const bad of [
    "services:\n  a:\n    privileged: true\n",
    "services:\n  a:\n    network_mode: host\n",
    "services:\n  a:\n    volumes: ['/var/run/docker.sock:/var/run/docker.sock']\n",
    "services:\n  a:\n    volumes: ['/:/host']\n",
    "services:\n  a:\n    volumes: ['/etc:/x:ro']\n",
    "services:\n  a:\n    cap_add: [SYS_ADMIN]\n",
    "services:\n  a:\n    pid: host\n",
    "services:\n  a:\n    devices: ['/dev/sda']\n",
  ]) {
    assert.ok(composeRisks(bad).length > 0, bad);
    const r = await check(memReader({ ...base, "runtipi/docker-compose.yml": bad }));
    assert.ok(!passed(r.results), bad);
  }
  // What our own apps legitimately use stays allowed.
  assert.deepEqual(composeRisks("services:\n  f:\n    cap_add: [CHOWN, SETUID, SETGID]\n    volumes: ['${ROOT_FOLDER_HOST}/media:/srv', '${APP_DATA_DIR}/data:/data']\n"), []);
});

test("an argument over 120 KB is refused, since no box can start it", async () => {
  const huge = "x".repeat(130000);
  for (const bad of [
    `services:\n  app:\n    command: ["python", "-c", "${huge}"]\n`,
    `services:\n  app:\n    entrypoint: "${huge}"\n`,
    `services:\n  app:\n    environment:\n      BLOB: "${huge}"\n`,
    `services:\n  app:\n    environment: ["BLOB=${huge}"]\n`,
  ]) {
    const risks = composeRisks(bad);
    assert.equal(risks.length, 1, bad.slice(0, 60));
    assert.match(risks[0], /^app (command|entrypoint|environment) argument is 130 KB; Linux refuses over 128 KiB/);
  }
  const r = await check(memReader({ ...base, "runtipi/docker-compose.yml": `services:\n  app:\n    command: ["python", "-c", "${huge}"]\n` }));
  assert.ok(!passed(r.results));
  // Multibyte text counts in UTF-8 bytes, and ordinary sizes stay allowed.
  assert.equal(composeRisks(`services:\n  app:\n    command: ["${"é".repeat(61000)}"]\n`).length, 1);
  assert.deepEqual(composeRisks(`services:\n  app:\n    command: ["python", "-c", "${"x".repeat(100000)}"]\n    environment: {A: 1, B: null}\n`), []);
});

test("path traversal is never read", async () => {
  assert.equal(safePath("../etc/passwd"), null);
  assert.equal(safePath("/etc/passwd"), null);
  assert.equal(safePath("a//b"), null);
  assert.equal(safePath("./runtipi/config.json"), "runtipi/config.json");
});

test("repo parsing", () => {
  assert.deepEqual(parseRepo("https://github.com/Owner/Repo.git"), { owner: "Owner", repo: "Repo", key: "github:owner/repo", url: "https://github.com/Owner/Repo" });
  assert.equal(parseRepo("owner/repo").key, "github:owner/repo");
  assert.equal(parseRepo("git@github.com:o/r").key, "github:o/r");
  assert.equal(parseRepo("https://evil.com/o/r"), null);
  assert.equal(parseRepo("o/r/extra"), null);
  assert.equal(parseRepo("o/.."), null);
});

test("ref advertisement parsing", () => {
  const sha = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const txt = `001e# service=git-upload-pack\n0000015${sha} HEAD\0multi_ack symref=HEAD:refs/heads/main agent=x\n003f${sha} refs/heads/main\n003f${sha2} refs/tags/v1\n0000`;
  const r = parseRefs(txt);
  assert.equal(r.head, sha);
  assert.equal(r.symref, "refs/heads/main");
  assert.equal(r.refs["refs/tags/v1"], sha2);
});

test("category is optional and limited to the four shelves", async () => {
  const withCat = (c) => ({ ...base, "wizard.md": base["wizard.md"].replace("type: service\n", `type: service\ncategory: ${c}\n`) });
  assert.ok(passed((await check(memReader(withCat("system")))).results));
  assert.match(failures((await check(memReader(withCat("games")))).results).join(), /category/);
});

test("icon is optional; when set it must exist and be png/jpg", async () => {
  const withIcon = (i, files = {}) => ({ ...base, ...files, "wizard.md": base["wizard.md"].replace("type: service\n", `type: service\nicon: ${i}\n`) });
  const ok = await check(memReader(withIcon("icon.png", { "icon.png": "x" })));
  assert.ok(passed(ok.results), failures(ok.results).join());
  assert.equal(ok.logo, "icon.png");
  assert.match(failures((await check(memReader(withIcon("icon.png")))).results).join(), /icon/);
  assert.match(failures((await check(memReader(withIcon("icon.svg", { "icon.svg": "x" })))).results).join(), /icon/);
});

test("tags are optional, from the purpose list, max 3", async () => {
  const withTags = (t) => ({ ...base, "wizard.md": base["wizard.md"].replace("type: service\n", `type: service\ntags: ${t}\n`) });
  const ok = await check(memReader(withTags("[video, audio]")));
  assert.ok(passed(ok.results), failures(ok.results).join());
  assert.deepEqual(ok.data.tags, ["video", "audio"]);
  assert.match(failures((await check(memReader(withTags("[video, games]")))).results).join(), /tags are from the Wizard purpose list \(games\)/);
  assert.match(failures((await check(memReader(withTags("video")))).results).join(), /purpose list/);
  assert.match(failures((await check(memReader(withTags("[video, audio, data, home]")))).results).join(), /at most 3 tags/);
});

test("home-network is a known need (apps that only work on a home connection)", async () => {
  const { NEEDS } = await import("../src/checker.js");
  assert.ok(NEEDS.has("home-network"));
});

import { idIsName, LEGACY_IDS } from "../src/checker.js";

test("app id is the app's name (kebab-case, wizard- prefix, staging labels); legacy ids frozen", () => {
  for (const [id, name] of [["movies", "Movies"], ["connected-accounts", "Connected accounts"], ["wizard-calendar", "Calendar"],
    ["wizard-files", "Wizard Files"], ["movies-next", "Movies (test)"], ["search-preview", "Search (Oscar preview)"],
    ["agent-philosopher", "Philosopher (agent)"]]) assert.ok(idIsName(id, name), `${id} / ${name}`);
  for (const [id, name] of [["cinequeue", "Movies"], ["popcornbox", "Movies"], ["usuals", "Food"], ["movies", ""]])
    assert.ok(!idIsName(id, name), `${id} / ${name}`);
  assert.ok(LEGACY_IDS.has("wizard-ux") && !LEGACY_IDS.has("popcornbox"));
  for (const id of ["cinequeue", "usuals", "outline-streaming-demo", "wizard-connectors", "voice-outline"])
    assert.ok(!LEGACY_IDS.has(id), `${id} has a named successor; do not restore its exception`);
});

// Cloud switches (DECISIONS #118, wizard-os#1617), mirroring wizard-os tools/tests/test_cloud_switches.py.
import { gzipSync } from "node:zlib";
import { tarFiles } from "../src/github.js";
import { cloudSource } from "../src/checker.js";

const CLOUD = { "readable-inbox": { sends: "the text of every notification", to: "the AI provider the router picks" } };
const OFF = `READABLE_SWITCH = "readable-inbox"
SWITCHES = [
    {"id": READABLE_SWITCH, "name": "Readable inbox",
     "description": "Rewritten (in plain words).",
     "default": False, "issues": ["humanitylabs-org/notifications#45"]},
    {"id": "compact", "name": "Compact", "default": True},
]

def post_switch(saved, body):
    saved[body["id"]] = bool(body["on"])
`;
const GATE = "cloud switches are off until the owner turns them on (DECISIONS #118)";
const SHAPE = "cloud switches declare sends and to";
const MODELS = "model features are gated by a cloud switch or the owner's tap (DECISIONS #118)";
const HOSTS = "calls to cloud AI hosts are declared and gated (DECISIONS #118)";

async function cloudRules({ cloud = CLOUD, files = { "app/server.py": OFF }, models, hosts } = {}) {
  const sw = { contract: "wizard.app-switches/1", path: "/api/switches", ...(cloud !== null ? { cloud } : {}) };
  const extra = `switches: ${JSON.stringify(sw)}\n` + (models ? `requires: ${JSON.stringify({ models })}\n` : "")
    + (hosts !== undefined ? `cloud_hosts: ${JSON.stringify(hosts)}\n` : "");
  const all = { ...base, ...files, "wizard.md": base["wizard.md"].replace("provides: [diagnostics]\n", `provides: [diagnostics]\n${extra}`) };
  const read = memReader(all);
  read.sources = async (want) => Object.entries(all).filter(([p, t]) => t != null && want(p));
  const r = await check(read);
  return Object.fromEntries(r.results.map((x) => [x.rule, [x.ok, x.detail]]));
}

test("cloud switch off by default passes; no cloud switches adds no rule", async () => {
  const r = await cloudRules();
  assert.ok(r[SHAPE][0] && r[GATE][0], r[GATE][1]);
  const none = await cloudRules({ cloud: null });
  assert.ok(!(GATE in none) && !(SHAPE in none));
  assert.ok(!(MODELS in r));
});

test("a cloud switch that defaults on fails (Python, JS, kwargs)", async () => {
  const r = await cloudRules({ files: { "app/server.py": OFF.replace('"default": False', '"default": True') } });
  assert.equal(r[GATE][0], false);
  assert.match(r[GATE][1], /app\/server\.py:3 readable-inbox defaults on/);
  const js = "export const SWITCHES = [{ id: 'readable-inbox', name: 'R', default: true, issues: [] }]\n";
  assert.equal((await cloudRules({ files: { "server/switches.mjs": js } }))[GATE][0], false);
  assert.equal((await cloudRules({ files: { "app/s.py": 'S = [Switch(id="readable-inbox", name="R", default=True)]\n' } }))[GATE][0], false);
});

test("adoption or migration code writing a cloud switch on fails, also through a constant", async () => {
  const adopt = OFF + `
def adopted_state_file(sw):
    with open(sw, "w") as f:
        json.dump({"readable-inbox": True, "_tried": {"readable-inbox": True}}, f)
`;
  const r = await cloudRules({ files: { "mcp/tools.py": adopt } });
  assert.equal(r[GATE][0], false);
  assert.match(r[GATE][1], /mcp\/tools\.py:14 writes readable-inbox on/);
  for (const line of ["saved[READABLE_SWITCH] = True", "set_switch(READABLE_SWITCH, on=True)", "migrate({READABLE_SWITCH: True})", 'set_switch("readable-inbox", True)']) {
    assert.equal((await cloudRules({ files: { "app/server.py": `${OFF}\n${line}\n` } }))[GATE][0], false, line);
  }
  assert.equal((await cloudRules({ files: { "app/server.py": OFF, "app/defaults/switches.json": '{"readable-inbox": true}' } }))[GATE][0], false);
});

test("tests may turn a cloud switch on", async () => {
  const r = await cloudRules({ files: { "app/server.py": OFF, "tests/test_x.py": 'set_switch("readable-inbox", on=True)\n', "app/x.test.mjs": "flip('readable-inbox', true)\n" } });
  assert.ok(r[GATE][0], r[GATE][1]);
});

test("cloud switches with a bad shape fail", async () => {
  for (const cloud of [{}, [], "yes", { "readable-inbox": { sends: "x" } }, { "Bad Id": { sends: "x", to: "y" } }, { "readable-inbox": { sends: "x", to: "y", extra: 1 } }]) {
    const r = await cloudRules({ cloud });
    assert.equal(r[SHAPE][0], false, JSON.stringify(cloud));
    assert.ok(!(GATE in r));
  }
});

test("every model feature is gated by a cloud switch or owner_asks; private_data alone is not a gate", async () => {
  const f = { label: "Rewrite", tier: "standard", tested_on: "claude-sonnet-5" };
  assert.equal((await cloudRules({ models: { readable: f } }))[MODELS][0], false);
  assert.equal((await cloudRules({ models: { readable: { ...f, switch: "other" } } }))[MODELS][0], false);
  assert.equal((await cloudRules({ models: { readable: { ...f, switch: "readable-inbox" } } }))[MODELS][0], true);
  assert.equal((await cloudRules({ cloud: null, models: { ask: { ...f, owner_asks: true } } }))[MODELS][0], true);
  assert.equal((await cloudRules({ cloud: null, models: { ask: { ...f, private_data: true } } }))[MODELS][0], false);
  assert.equal((await cloudRules({ cloud: null, models: { ask: { ...f, owner_asks: "yes" } } }))[MODELS][0], false);
});

test("the Worker reads source files from the commit's tarball, skipping tests, vendored and big files", async () => {
  const enc = new TextEncoder();
  const block = (name, body, type = "0") => {
    const h = new Uint8Array(512);
    h.set(enc.encode(name.slice(0, 100)), 0);
    h.set(enc.encode(body.length.toString(8).padStart(11, "0")), 124);
    h[156] = type.charCodeAt(0);
    const data = new Uint8Array(Math.ceil(body.length / 512) * 512);
    data.set(body);
    return [h, data];
  };
  const longPath = `o-r-abc/${"deep/".repeat(25)}x.py`;
  const pax = enc.encode(`${`path=${longPath}`.length + 5} path=${longPath}\n`);
  const parts = [
    ...block("o-r-abc/", new Uint8Array(0), "5"),
    ...block("o-r-abc/app/server.py", enc.encode(OFF)),
    ...block("o-r-abc/tests/test_x.py", enc.encode("x")),
    ...block("o-r-abc/node_modules/a/index.js", enc.encode("x")),
    ...block("o-r-abc/app/logo.png", enc.encode("x")),
    ...block("o-r-abc/app/big.json", new Uint8Array(2_000_001)),
    ...block("o-r-abc/PaxHeader", pax, "x"), ...block("o-r-abc/short", enc.encode("saved['readable-inbox'] = True\n")),
    new Uint8Array(1024),
  ];
  const tar = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((o, p) => (tar.set(p, o), o + p.length), 0);
  const stream = new Blob([gzipSync(tar)]).stream().pipeThrough(new DecompressionStream("gzip"));
  const files = await tarFiles(stream, cloudSource);
  assert.deepEqual(files.map(([p]) => p), ["app/server.py", `${"deep/".repeat(25)}x.py`]);
  assert.equal(files[0][1], OFF);
  const capped = await tarFiles(new Blob([gzipSync(tar)]).stream().pipeThrough(new DecompressionStream("gzip")), cloudSource, 1);
  assert.equal(capped.length, 1);
  assert.equal(capped.truncated, true, "a capped scan says so");
  assert.equal(files.truncated, undefined, "a whole scan is not marked truncated");
});

test("a direct call to a cloud AI host is declared with what it sends and one gate", async () => {
  const call = { "app/server.py": OFF, "app/summary.py": 'import x\nURL = "https://inference.tinfoil.sh/v1/chat/completions"\n' };
  let r = await cloudRules({ files: call });
  assert.equal(r[HOSTS][0], false);
  assert.match(r[HOSTS][1], /app\/summary\.py:2 calls inference\.tinfoil\.sh/);
  r = await cloudRules({ files: call, hosts: { "inference.tinfoil.sh": { sends: "a chat", owner_asks: true } } });
  assert.ok(r[HOSTS][0], r[HOSTS][1]);
  r = await cloudRules({ files: call, hosts: { "inference.tinfoil.sh": { sends: "a chat", switch: "readable-inbox" } } });
  assert.ok(r[HOSTS][0], r[HOSTS][1]);
  for (const bad of [{}, { "inference.tinfoil.sh": { owner_asks: true } }, { "inference.tinfoil.sh": { sends: "x" } },
    { "inference.tinfoil.sh": { sends: "x", switch: "nope" } }, { "inference.tinfoil.sh": { sends: "x", owner_asks: "yes" } },
    { "inference.tinfoil.sh": { sends: "x", owner_asks: true, owner_route: true } }, { "inference.tinfoil.sh": { sends: "a\nb", owner_route: true } }]) {
    assert.equal((await cloudRules({ files: call, hosts: bad }))[HOSTS][0], false, JSON.stringify(bad));
  }
  const quiet = { "app/server.py": OFF, "app/x.py": 'URL = "https://docs.tinfoil.sh/x"  # api.openai.com.evil.example\n',
    "tests/test_x.py": 'URL = "https://api.anthropic.com/v1/messages"\n' };
  assert.ok(!(HOSTS in (await cloudRules({ files: quiet }))));
});

test("a scan cut short by the file cap fails the cloud rule instead of passing on part of the repo", async () => {
  const sw = { contract: "wizard.app-switches/1", path: "/api/switches", cloud: CLOUD };
  const all = { ...base, "app/server.py": OFF, "wizard.md": base["wizard.md"].replace("provides: [diagnostics]\n", `provides: [diagnostics]\nswitches: ${JSON.stringify(sw)}\n`) };
  const read = memReader(all);
  read.sources = async () => Object.assign([["app/server.py", OFF]], { truncated: true });
  const r = Object.fromEntries((await check(read)).results.map((x) => [x.rule, [x.ok, x.detail]]));
  assert.equal(r[GATE][0], false);
  assert.match(r[GATE][1], /more source than the index can scan/);
});

// wizard-os#1623: Tinfoil only through an attesting client (the Tinfoil app, Tinfoil's SDK or tinfoil-proxy).
test("a direct Tinfoil call fails with file and line; SDK, app link, help links and tests pass", async () => {
  const direct = await cloudRules({ cloud: null, files: { "app/translation.py": "import json\nURL = 'https://inference.tinfoil.sh/v1/chat/completions'\n" } });
  assert.equal(direct[TINFOIL_RULE][0], false);
  assert.match(direct[TINFOIL_RULE][1], /app\/translation\.py:2 names inference\.tinfoil\.sh/);
  const bare = await cloudRules({ cloud: null, files: { "server/a.mjs": "const HOSTS = new Set(['inference.tinfoil.sh'])\nfetch(`https://${h}/v1`)\n" } });
  assert.match(bare[TINFOIL_RULE][1], /server\/a\.mjs:1 names inference\.tinfoil\.sh/);
  const fine = await cloudRules({ cloud: null, files: { "app/m.py": "from tinfoil import TinfoilAI\n", "app/link.py": "APP = 'http://wizard-tinfoil:18804'\n",
    "app/help.py": "HELP = 'https://dash.tinfoil.sh/?tab=api-keys https://docs.tinfoil.sh/sdk'\n", "tests/test_t.py": "U = 'https://inference.tinfoil.sh/v1'\n",
    "app/look.py": "U = 'https://inference.tinfoil.sh.example.net/v1'\n", "ops/run.py": "cmd = ['tinfoil-proxy', '--host', 'websearch.tinfoil.sh']\n",
    "ops/compose.yml": "EGRESS_ALLOWLIST_HOSTS: api.openai.com inference.tinfoil.sh\n", "app/e.py": "if h.endswith('.tinfoil.sh'): pass\n" } });
  assert.ok(fine[TINFOIL_RULE][0], fine[TINFOIL_RULE][1]);
  assert.deepEqual(tinfoilDirectProblems([["app/relay.py", "E = 'https://inference.tinfoil.sh'"]], { provides: ["private-inference"] }), []);
});
