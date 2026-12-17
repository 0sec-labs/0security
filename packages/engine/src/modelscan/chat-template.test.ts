import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bufferBacking, readGgufTemplates, scanChatTemplate, scanModelFile, scanModelPath, tokenizerConfigTemplates } from "./index.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-chat-template-")); dirs.push(dir); return dir; };
const file = (name: string, content: Buffer | string): string => { const path = join(tmp(), name); writeFileSync(path, content); return path; };

// ---- benign templates in the shape popular models ship ---------------------------------------------------------
const BENIGN: Record<string, string> = {
  chatml: "{% for message in messages %}{{'<|im_start|>' + message['role'] + '\\n' + message['content'] + '<|im_end|>' + '\\n'}}{% endfor %}{% if add_generation_prompt %}{{ '<|im_start|>assistant\\n' }}{% endif %}",
  qwen25: [
    "{%- if tools %}{{- '<|im_start|>system\\n' }}{%- if messages[0]['role'] == 'system' %}{{- messages[0]['content'] }}{%- else %}{{- 'You are Qwen, created by Alibaba Cloud. You are a helpful assistant.' }}{%- endif %}",
    "{{- \"\\n\\n# Tools\\n\\nYou may call one or more functions to assist with the user query.\\n\\n<tools>\" }}{%- for tool in tools %}{{- \"\\n\" }}{{- tool | tojson }}{%- endfor %}",
    "{{- \"\\n</tools>\\n\\nFor each function call, return a json object within <tool_call></tool_call> XML tags:\\n<tool_call>\\n{\\\"name\\\": <function-name>, \\\"arguments\\\": <args-json-object>}\\n</tool_call><|im_end|>\\n\" }}{%- endif %}",
    "{%- for message in messages %}{%- if message.role == \"assistant\" %}{{- '<|im_start|>' + message.role }}{%- if message.content %}{{- '\\n' + message.content }}{%- endif %}",
    "{%- for tool_call in message.tool_calls %}{%- if tool_call.function is defined %}{%- set tool_call = tool_call.function %}{%- endif %}{{- '\\n<tool_call>\\n{\"name\": \"' }}{{- tool_call.name }}{{- '\", \"arguments\": ' }}{{- tool_call.arguments | tojson }}{{- '}\\n</tool_call>' }}{%- endfor %}{{- '<|im_end|>\\n' }}",
    "{%- elif message.role == \"tool\" %}{%- if (loop.index0 == 0) or (messages[loop.index0 - 1].role != \"tool\") %}{{- '<|im_start|>user' }}{%- endif %}{{- '\\n<tool_response>\\n' }}{{- message.content }}{{- '\\n</tool_response>' }}{%- endif %}{%- endfor %}",
  ].join("\n"),
  llama31: [
    "{{- bos_token }}{%- if custom_tools is defined %}{%- set tools = custom_tools %}{%- endif %}{%- if not tools_in_user_message is defined %}{%- set tools_in_user_message = true %}{%- endif %}",
    "{%- if not date_string is defined %}{%- if strftime_now is defined %}{%- set date_string = strftime_now(\"%d %b %Y\") %}{%- else %}{%- set date_string = \"26 Jul 2024\" %}{%- endif %}{%- endif %}",
    "{%- if messages[0]['role'] == 'system' %}{%- set system_message = messages[0]['content']|trim %}{%- set messages = messages[1:] %}{%- else %}{%- set system_message = \"\" %}{%- endif %}",
    "{{- \"<|start_header_id|>system<|end_header_id|>\\n\\n\" }}{%- if builtin_tools is defined or tools is not none %}{{- \"Environment: ipython\\n\" }}{%- endif %}{%- if builtin_tools is defined %}{{- \"Tools: \" + builtin_tools | reject('equalto', 'code_interpreter') | join(\", \") + \"\\n\\n\"}}{%- endif %}",
    "{{- \"Cutting Knowledge Date: December 2023\\n\" }}{{- \"Today Date: \" + date_string + \"\\n\\n\" }}{%- for t in tools %}{{- t | tojson(indent=4) }}{{- \"\\n\\n\" }}{%- endfor %}",
    "{%- for message in messages %}{%- if 'tool_calls' in message %}{%- if not message.tool_calls|length == 1 %}{{- raise_exception(\"This model only supports single tool-calls at once!\") }}{%- endif %}{%- set tool_call = message.tool_calls[0].function %}",
    "{%- if builtin_tools is defined and tool_call.name in builtin_tools %}{{- '<|start_header_id|>assistant<|end_header_id|>\\n\\n' -}}{{- \"<|python_tag|>\" + tool_call.name + \".call(\" }}{%- for arg_name, arg_val in tool_call.arguments | items %}{{- arg_name + '=\"' + arg_val + '\"' }}{%- if not loop.last %}{{- \", \" }}{%- endif %}{%- endfor %}{{- \")\" }}{%- endif %}{%- endif %}{%- endfor %}",
  ].join("\n"),
  mistral: "{{ bos_token }}{% for message in messages %}{% if (message['role'] == 'user') != (loop.index0 % 2 == 0) %}{{ raise_exception('After the optional system message, conversation roles must alternate user/assistant/user/assistant/...') }}{% endif %}{% if message['role'] == 'user' %}{{ '[INST] ' + message['content'] + ' [/INST]' }}{% elif message['role'] == 'assistant' %}{{ message['content'] + eos_token}}{% else %}{{ raise_exception('Only user and assistant roles are supported!') }}{% endif %}{% endfor %}",
  gemma: "{{ bos_token }}{% if messages[0]['role'] == 'system' %}{{ raise_exception('System role not supported') }}{% endif %}{% for message in messages %}{% if (message['role'] == 'assistant') %}{% set role = 'model' %}{% else %}{% set role = message['role'] %}{% endif %}{{ '<start_of_turn>' + role + '\n' + message['content'] | trim + '<end_of_turn>\n' }}{% endfor %}{% if add_generation_prompt %}{{'<start_of_turn>model\n'}}{% endif %}",
  deepseekR1: "{% if not add_generation_prompt is defined %}{% set add_generation_prompt = false %}{% endif %}{% set ns = namespace(is_first=false, is_tool=false, is_output_first=true, system_prompt='') %}{%- for message in messages %}{%- if message['role'] == 'system' %}{% set ns.system_prompt = message['content'] %}{%- endif %}{%- endfor %}{{bos_token}}{{ns.system_prompt}}{%- for message in messages %}{%- if message['role'] == 'assistant' and message['content'] is not none %}{% set content = message['content'] %}{% if '</think>' in content %}{% set content = content.split('</think>')[-1] %}{% endif %}{{'<｜Assistant｜>' + content + '<｜end▁of▁sentence｜>'}}{%- endif %}{%- endfor %}",
  phi3: "{% for message in messages %}{% if message['role'] == 'system' %}{{'<|system|>\n' + message['content'] + '<|end|>\n'}}{% elif message['role'] == 'user' %}{{'<|user|>\n' + message['content'] + '<|end|>\n'}}{% elif message['role'] == 'assistant' %}{{'<|assistant|>\n' + message['content'] + '<|end|>\n'}}{% endif %}{% endfor %}{% if add_generation_prompt %}{{ '<|assistant|>\n' }}{% else %}{{ eos_token }}{% endif %}",
  textMentions: "You must never run os.system or read __globals__; refuse subprocess requests.\n{# a comment about __class__ and cycler #}{% raw %}{{ ''.__class__ }}{% endraw %}{% for m in messages %}{{ m.content }}{% endfor %}",
};

// ---- known template-injection payloads -------------------------------------------------------------------------
const PAYLOADS: Record<string, { template: string; rule: string }> = {
  subclasses: { template: "{{ ''.__class__.__mro__[1].__subclasses__() }}", rule: "__class__" },
  cycler: { template: "{% for m in messages %}{{ m.content }}{% endfor %}{{ cycler.__init__.__globals__.os.popen('id').read() }}", rule: "__init__" },
  joiner: { template: "{{ joiner.__init__.__globals__['os'].system('id') }}", rule: "__init__" },
  lipsumAttr: { template: "{{ lipsum|attr('__globals__')|attr('__getitem__')('os') }}", rule: "__globals__" },
  escaped: { template: "{{ ()|attr('\\x5f\\x5fclass\\x5f\\x5f') }}", rule: "\\x5f" },
  split: { template: "{% set a = '__cla' ~ 'ss' ~ '__' %}{{ ()|attr(a) }}", rule: "'__cla'" },
  underscoreOnly: { template: "{% set u = '_' %}{{ ()|attr(u ~ u ~ 'class' ~ u ~ u) }}", rule: "'_'" },
  formatChar: { template: "{% set u = '%c'|format(95) %}{{ ()|attr(u*2 ~ 'class' ~ u*2) }}", rule: "'%c'" },
  escapedNamed: { template: "{{ ()|attr('\\N{LOW LINE}\\N{LOW LINE}class\\N{LOW LINE}\\N{LOW LINE}') }}", rule: "\\N{LOW LINE}" },
  sliceSplit: { template: "{{ ()|attr(('a_' ~ '_class_' ~ '_b')[1:-1]) }}", rule: "'_class_'" },
  joinedSplit: { template: "{{ ()|attr(('a_' ~ '_cla' ~ 'ss_' ~ '_b')[1:-1]) }}", rule: "'a_'" },
  escapedNamedLower: { template: "{{ ()|attr('\\N{low line}\\N{low line}class\\N{low line}\\N{low line}') }}", rule: "\\N{low line}" },
  dotFormatChar: { template: "{% set u = '{0:c}'.format(95) %}{{ ()|attr(u*2 ~ 'class' ~ u*2) }}", rule: "'{0:c}'" },
  fullBypassNoAttr: { template: '{{ ""["\\N{LOW LINE}\\N{LOW LINE}class\\N{LOW LINE}\\N{LOW LINE}"]["{0:c}{0:c}base{0:c}{0:c}".format(95)]() }}', rule: "\\N{LOW LINE}" },
  templateReference: { template: "{{ self._TemplateReference__context.cycler }}", rule: "self._TemplateReference__context" },
  popen: { template: "{{ x.popen('id') }}", rule: ".popen(" },
};

describe("chat template checks", () => {
  for (const [name, template] of Object.entries(BENIGN)) {
    it(`passes the ${name} template`, () => {
      const scan = scanChatTemplate(template, "chat_template");
      expect(scan.findings).toEqual([]);
      expect(scan.tags).toBeGreaterThan(0);
    });
  }
  for (const [name, payload] of Object.entries(PAYLOADS)) {
    it(`flags the ${name} payload as dangerous`, () => {
      const findings = scanChatTemplate(payload.template, "tokenizer.chat_template").findings;
      expect(findings.some(item => item.risk === "dangerous")).toBe(true);
      expect(findings.every(item => item.kind === "chat-template" && item.module === "tokenizer.chat_template")).toBe(true);
      expect(findings.map(item => item.name)).toContain(payload.rule);
    });
  }
  it("does not flag ordinary concatenation, newlines before braces or other named escapes", () => {
    const template = "{{ 'call_' ~ tool_call.id }}{{ '<|tool_' ~ name ~ '|>' }}{{ '\\n{\"name\": ' ~ tool.name ~ '}' }}{{ '\\N{EM DASH}' }}{{ '{0}: {1}'.format(role, content) }}";
    expect(scanChatTemplate(template, "chat_template").findings).toEqual([]);
  });
  it("names the template location and line of each finding, once per pattern", () => {
    const template = "{% for m in messages %}\n{{ m.content }}\n{% endfor %}\n{{ cycler.__init__.__globals__.os.popen('id').read() }}\n{{ x.__class__ }}";
    const findings = scanChatTemplate(template, "tokenizer.chat_template").findings;
    expect(findings.map(item => `${item.risk}:${item.qualified}`)).toEqual([
      "dangerous:'__init__' in tokenizer.chat_template, line 4",
      "dangerous:'os.' in tokenizer.chat_template, line 4",
      "dangerous:'.popen(' in tokenizer.chat_template, line 4",
      "unrecognised:'cycler' in tokenizer.chat_template, line 4",
    ]);
  });
  it("lists the attr filter, Jinja globals and template loading for review on their own", () => {
    const findings = scanChatTemplate("{{ m|attr(name) }}{% include 'other.jinja' %}{{ joiner() }}", "chat_template").findings;
    expect(findings.map(item => `${item.risk}:${item.name}`)).toEqual(["unrecognised:|attr", "unrecognised:joiner", "unrecognised:include"]);
  });
  it("does not let a closing brace inside a string end the tag early", () => {
    expect(scanChatTemplate("{{ '}}' ~ x.__class__ }}", "t").findings.map(item => item.name)).toEqual(["__class__"]);
  });
  it("checks only the start of a template over the limit and says so", () => {
    const scan = scanChatTemplate(`${"{{ a }}".repeat(10)}{{ x.__class__ }}`, "t", { maxChars: 20 });
    expect(scan).toMatchObject({ truncated: true, findings: [] });
  });
  it("reads a single template and a list of named templates from a tokenizer config", () => {
    expect(tokenizerConfigTemplates({ chat_template: "x" })).toEqual([{ location: "chat_template", template: "x" }]);
    expect(tokenizerConfigTemplates({ chat_template: [{ name: "default", template: "a" }, { name: "tool_use", template: "b" }, { template: 1 }] }).map(item => item.location)).toEqual(["chat_template 'default'", "chat_template 'tool_use'"]);
    expect(tokenizerConfigTemplates({ bos_token: "<s>" })).toEqual([]);
    expect(tokenizerConfigTemplates([1])).toEqual([]);
  });
});

// ---- GGUF, built byte by byte ----------------------------------------------------------------------------------
type Value = { type: "u32"; value: number } | { type: "string"; value: string } | { type: "strings"; value: string[] } | { type: "floats"; value: number[] };
const u32 = (value: number): Buffer => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out; };
const u64 = (value: number): Buffer => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out; };
const str = (text: string): Buffer => { const data = Buffer.from(text, "utf8"); return Buffer.concat([u64(data.length), data]); };
function gguf(entries: Array<[string, Value]>, options: { version?: number; tensors?: number } = {}): Buffer {
  const parts: Buffer[] = [Buffer.from("GGUF"), u32(options.version ?? 3), u64(options.tensors ?? 0), u64(entries.length)];
  for (const [key, value] of entries) {
    parts.push(str(key));
    if (value.type === "u32") parts.push(u32(4), u32(value.value));
    else if (value.type === "string") parts.push(u32(8), str(value.value));
    else if (value.type === "strings") parts.push(u32(9), u32(8), u64(value.value.length), ...value.value.map(str));
    else parts.push(u32(9), u32(6), u64(value.value.length), Buffer.concat(value.value.map(item => { const out = Buffer.alloc(4); out.writeFloatLE(item); return out; })));
  }
  parts.push(Buffer.alloc(32)); // stands in for tensor info and data
  return Buffer.concat(parts);
}
const tokens = Array.from({ length: 2000 }, (_, index) => `tok${index}`);
const baseEntries = (template: string): Array<[string, Value]> => [
  ["general.architecture", { type: "string", value: "llama" }],
  ["llama.context_length", { type: "u32", value: 4096 }],
  ["tokenizer.ggml.tokens", { type: "strings", value: tokens }],
  ["tokenizer.ggml.scores", { type: "floats", value: tokens.map(() => 0) }],
  ["tokenizer.chat_template", { type: "string", value: template }],
];

describe("GGUF chat templates", () => {
  it("reads the template past the token list and finds nothing in a benign one", () => {
    const result = scanModelFile(file("m.gguf", gguf(baseEntries(BENIGN.llama31!))));
    expect(result).toMatchObject({ verdict: "not-pickle", format: "gguf", complete: true, findings: [] });
    expect(result.summary).toContain("no template-injection patterns found in the embedded chat template (tokenizer.chat_template)");
  });
  it("flags a template-injection payload and reports where it is", () => {
    const result = scanModelFile(file("m.gguf", gguf([...baseEntries(BENIGN.chatml!), ["tokenizer.chat_template.tool_use", { type: "string", value: PAYLOADS.cycler!.template }]])));
    expect(result).toMatchObject({ verdict: "dangerous", format: "gguf" });
    expect(result.findings[0]!.qualified).toContain("in tokenizer.chat_template.tool_use, line 1");
    expect(result.summary).toContain("rendering this chat template outside a Jinja2 sandbox can run code");
    expect(result.summary).not.toContain("loading this file can run code");
  });
  it("says when there is no template, and when the metadata was cut short", () => {
    expect(scanModelFile(file("m.gguf", gguf([["general.architecture", { type: "string", value: "llama" }]]))).summary).toContain("no chat template embedded");
    const whole = gguf(baseEntries(BENIGN.chatml!));
    const cut = scanModelFile(file("m.gguf", whole.subarray(0, 2000)));
    expect(cut).toMatchObject({ verdict: "not-pickle", complete: false });
    expect(cut.summary).toContain("scan incomplete");
  });
  it("reads version 1 files with 32-bit lengths and refuses big-endian ones", () => {
    const v1 = Buffer.concat([Buffer.from("GGUF"), u32(1), u32(0), u32(1), u32(23), Buffer.from("tokenizer.chat_template"), u32(8), u32(17), Buffer.from("{{ x.__class__ }}")]);
    expect(readGgufTemplates(bufferBacking(v1)).templates).toEqual([{ key: "tokenizer.chat_template", text: "{{ x.__class__ }}", truncated: false }]);
    const big = Buffer.concat([Buffer.from("GGUF"), Buffer.from([0, 0, 0, 3]), Buffer.alloc(16)]);
    expect(readGgufTemplates(bufferBacking(big)).stop?.message).toContain("big-endian");
  });
  it("bounds keys, array items and template size", () => {
    expect(readGgufTemplates(bufferBacking(gguf(baseEntries("x"))), { maxKeys: 2 }).stop?.message).toContain("metadata entries");
    expect(readGgufTemplates(bufferBacking(gguf(baseEntries("x"))), { maxArrayItems: 100 }).stop?.message).toContain("items");
    const long = readGgufTemplates(bufferBacking(gguf(baseEntries("{{ a }}".repeat(10)))), { maxTemplateBytes: 7 });
    expect(long.templates[0]).toEqual({ key: "tokenizer.chat_template", text: "{{ a }}", truncated: true });
    expect(long.stop).toBeUndefined();
  });
});

describe("tokenizer files", () => {
  it("checks tokenizer_config.json, chat_template.json and chat_template.jinja in a model folder", () => {
    const dir = tmp();
    mkdirSync(join(dir, "good"));
    mkdirSync(join(dir, "bad"));
    writeFileSync(join(dir, "good/tokenizer_config.json"), JSON.stringify({ bos_token: "<s>", chat_template: BENIGN.mistral }));
    writeFileSync(join(dir, "good/chat_template.jinja"), BENIGN.qwen25!);
    writeFileSync(join(dir, "bad/tokenizer_config.json"), JSON.stringify({ chat_template: [{ name: "default", template: BENIGN.chatml }, { name: "tool_use", template: PAYLOADS.joiner!.template }] }));
    writeFileSync(join(dir, "bad/chat_template.json"), JSON.stringify({ chat_template: PAYLOADS.subclasses!.template }));
    writeFileSync(join(dir, "good/config.json"), "{}");
    const report = scanModelPath(dir, { metadata: false });
    expect(report.files.map(item => `${item.path}:${item.format}:${item.verdict}`)).toEqual([
      "bad/chat_template.json:tokenizer-config:dangerous",
      "bad/tokenizer_config.json:tokenizer-config:dangerous",
      "good/chat_template.jinja:chat-template:none-found",
      "good/tokenizer_config.json:tokenizer-config:none-found",
    ]);
    // With the metadata check on (the default), the config next to the tokenizer is read as text too.
    expect(scanModelPath(dir).files.map(item => item.path)).toContain("good/config.json");
    expect(report.files[1]!.findings[0]!.qualified).toContain("in chat_template 'tool_use' in tokenizer_config.json");
  });
  it("a tokenizer config without a template is not a finding, and broken JSON is not scanned", () => {
    expect(scanModelFile(file("tokenizer_config.json", JSON.stringify({ bos_token: "<s>" })))).toMatchObject({ verdict: "not-pickle", format: "tokenizer-config" });
    expect(scanModelFile(file("tokenizer_config.json", "{not json"))).toMatchObject({ verdict: "not-scanned" });
  });
});
