import type { AgentId } from "../adapters/types.ts";

export const DELEGATION_MAX = 8;
const OPEN = "```codemax-delegate";
const FENCE = /^ {0,3}```codemax-delegate[\t ]*\r?\n([\s\S]*?)^ {0,3}```[\t ]*(?:\r?\n|$)/m;

export interface DelegatedTask {
  agent: AgentId;
  model?: string;
  role: "research" | "implementation";
  title: string;
  task: string;
  files: string[];
}

const RESEARCH_PROVIDERS = new Map<string, AgentId>([
  ["agy", "antigravity"], ["gemini", "antigravity"], ["antigravity", "antigravity"],
  ["claude", "claude"], ["claude code", "claude"], ["codex", "codex"], ["opencode", "opencode"],
  ["cursor", "cursor"], ["grok", "grok"], ["copilot", "copilot"],
]);

const WORKER_NOUN = "(?:subagents?|agents?|agentes|workers?)";
const COUNT = "(?:\\d+|one|two|three|four|five|six|seven|eight)";
const GROUP = new RegExp(`^(${COUNT})\\s+(.+?)(?:\\s+${WORKER_NOUN})?$`, "i");
const GROUP_SEPARATOR = new RegExp(`\\s*,\\s*(?:and\\s+)?|\\s+(?:and|plus|&)\\s+|(?<=\\b(?:agent|agents|agentes|worker|workers))\\s+(?=${COUNT}\\s)`, "i");

function nearModelWord(value: string, canonical: string): boolean {
  if (value === canonical) return true;
  if (value.length !== canonical.length) {
    const [longer, shorter] = value.length > canonical.length ? [value, canonical] : [canonical, value];
    return longer.length - shorter.length === 1 && [...longer].some((_, i) => longer.slice(0, i) + longer.slice(i + 1) === shorter);
  }
  const differences = [...value].flatMap((char, index) => char !== canonical[index] ? [index] : []);
  const [a, b] = differences;
  return differences.length === 1 || a !== undefined && b === a + 1 && differences.length === 2 && value[a] === canonical[b] && value[b] === canonical[a];
}

function researchGroup(text: string) {
  const match = GROUP.exec(text.trim());
  if (!match) return undefined;
  const [, countText, rawTarget] = match;
  const count = /^\d+$/.test(countText!) ? Number(countText) : ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight"].indexOf(countText!.toLowerCase());
  const target = rawTarget!.toLowerCase().replace(/\s+/g, " ");
  const gemini = /^(?:(gemini|geini) )?(?:(\d+(?:\.\d+)?) )?([a-z]+)(\s+(?:\((?:xhigh|high|medium|low)\)|xhigh|high|medium|low))?$/.exec(target);
  const family = gemini && ["hydrogen", "flash"].find((candidate) => gemini[3] === candidate || !!(gemini[1] || gemini[2]) && nearModelWord(gemini[3]!, candidate));
  if (gemini && family) {
    return { agent: "antigravity" as const, count, model: `gemini ${gemini[2] ?? (family === "hydrogen" ? "4" : "3.8")} ${family}${gemini[4] ?? ""}` };
  }
  const gpt = /^(?:(?:codex|gpt)[ -])?(\d+(?:\.\d+)?)[ -](terra|sol|astra|luna)$/.exec(target);
  if (gpt) return { agent: "codex" as const, count, model: `gpt-${gpt[1]}-${gpt[2]}` };
  if (/^(?:claude )?(?:haiku|sonnet|opus|fable)$/.test(target)) return { agent: "claude" as const, count, model: target.replace(/^claude /, "") };
  const agent = RESEARCH_PROVIDERS.get(target);
  return agent ? { agent, count } : undefined;
}

/** Explicit model groups sharing one research topic can launch without a planning turn. */
export function explicitResearchGroup(text: string) {
  const match = /^(?:please\s+)?(?:spin\s+(?:up|off)|spawn|launch|start|run)\s+(.+?)\s+(?:to|for)\s+(?:do\s+)?(?:(?:a|some)\s+)?(?:(?:quick|brief)\s+)?(?:research|reserch|reasearch)(?:\s+(?:on|into|about|of))?\s+([\s\S]+)$/i.exec(text.trim());
  if (!match) return undefined;
  const [, targets, subject] = match;
  if (!new RegExp(`\\b${WORKER_NOUN}\\b`, "i").test(targets!) || /\b(?:then|and)\s+(?:spawn|start|launch|use|have|\d+\s+\S+)/i.test(subject!)) return undefined;
  const groups = targets!.split(GROUP_SEPARATOR).map(researchGroup);
  if (!groups.every((group) => group !== undefined)) {
    if (!groups.some(Boolean) && !/\b(?:gemini|geini|gpt|hydrogen|terra|sol|astra|luna)\b/i.test(targets!)) return undefined;
    return { error: `Could not identify every requested research model in “${targets}”. Use model names such as Gemini 4 Hydrogen, Gemini 3.8 Flash, or GPT-6.2 Sol.` };
  }
  return { groups, subject: subject!.trim() };
}

/** A terse correction to a worker's model in an existing delegation. */
export function workerModelCorrection(text: string): string | undefined {
  const line = text.trim().replace(/[.!?]+$/, "");
  if (line.includes("\n")) return undefined;
  const match = /^(?:please\s+)?(?:use\s+(?:the\s+)?(.+?)\s+instead(?:\s+of\s+.+)?|(?:switch(?:\s+(?:the\s+)?(?:\w+\s+)?(?:worker|agent))?\s+to|retry\s+with)\s+(.+))$/i.exec(line);
  return (match?.[1] ?? match?.[2])?.replace(/\s+(?:agent|worker|model)$/i, "").trim();
}

export function delegationPrompt(lead: AgentId, available: string[], remaining: number) {
  return [
    "[CodeMax delegation]",
    `You are the lead (${lead}). The user has asked to delegate. Start workers through CodeMax, including workers on your own provider. CodeMax launches workers from your dispatch block. Never use the shell or another agent tool to launch them yourself.`,
    `Installed worker providers and any known model IDs: ${available.join("; ")}. You can request ${remaining} more workers in this request.`,
    "Honor the user's requested provider, model, role and worker count. Use one entry per worker, including multiple workers on the same model. Use the provider's model ID or name, or a family name like haiku or sonnet. Omit model only for a provider's default.",
    "To dispatch a batch, briefly say what the workers will do, then end your reply with this fenced JSON block. CodeMax runs entries in parallel and sends you their results in this session. Wait for those results before dispatching work that depends on them.",
    OPEN,
    '{"workers":[{"agent":"codex","model":"a model from that provider","role":"research","title":"Inspect parser inputs","task":"Self-contained brief with relevant decisions and the expected output","files":[]}]}',
    "```",
    "Use research for investigation and review. For implementation, list the project-relative files or directories each worker may change. Assign disjoint paths. Workers get private copies of the current project. Start with research when implementation depends on it.",
    "If a requested provider or model is unavailable, explain that to the user. Do not silently substitute another. After receiving results, integrate them, verify the work, and give the user a normal final answer.",
  ].join("\n");
}

export function parseDelegation(reply: string, remaining: number, available: ReadonlySet<AgentId>): DelegatedTask[] {
  const match = FENCE.exec(reply);
  if (!match || reply.slice(match.index + match[0].length).trim()) throw new Error("end the reply with one complete codemax-delegate JSON block");
  let workers: unknown;
  try {
    workers = JSON.parse(match[1]!)?.workers;
  } catch {
    throw new Error("use valid JSON in the delegation block");
  }
  if (!Array.isArray(workers) || !workers.length || workers.length > remaining) throw new Error(`request between 1 and ${remaining} workers`);
  const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim();
  return workers.map((w, i) => {
    if (!available.has(w?.agent)) throw new Error(`worker ${i + 1} needs an installed provider`);
    if (!nonempty(w.title) || !nonempty(w.task) || (w.model !== undefined && !nonempty(w.model))) throw new Error(`worker ${i + 1} needs a title, task and a valid model if specified`);
    if (w.role !== "implementation" && w.role !== "research") throw new Error(`worker ${i + 1} needs a research or implementation role`);
    const files = w.files ?? [];
    if (!Array.isArray(files) || files.some((path) => typeof path !== "string" || !/^[^/\\:\x00-\x1f]+(?:\/[^/\\:\x00-\x1f]+)*\/?$/.test(path) || path.split("/").some((part) => [".", "..", ".git"].includes(part.toLowerCase())))) {
      throw new Error(`worker ${i + 1} needs project-relative paths`);
    }
    if (w.role === "implementation" && !files.length) throw new Error(`worker ${i + 1} needs paths to implement`);
    const model = w.model?.trim();
    return { agent: w.agent, model: model?.toLowerCase() === "default" ? undefined : model, role: w.role, title: w.title.trim().slice(0, 80), task: w.task.trim(), files: w.role === "research" ? [] : files };
  });
}

/** Stream lead prose normally and intercept the trailing dispatch block, including split chunks. */
export class DelegationReply {
  private pending = "";
  private lineStart = true;
  request = "";

  push(text: string): string {
    if (this.request) {
      this.request += text;
      return "";
    }
    let rest = this.pending + text;
    this.pending = "";
    let visible = "";
    while (rest) {
      if (this.lineStart) {
        const start = rest.replace(/^ {0,3}/, "");
        if (start.startsWith(OPEN)) {
          this.request = rest;
          return visible;
        }
        if (OPEN.startsWith(start)) {
          this.pending = rest;
          return visible;
        }
      }
      const newline = rest.indexOf("\n");
      this.lineStart = newline !== -1;
      if (!this.lineStart) return visible + rest;
      visible += rest.slice(0, newline + 1);
      rest = rest.slice(newline + 1);
    }
    return visible;
  }

  finish(): string {
    return this.pending;
  }
}
