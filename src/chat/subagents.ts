import { BoxRenderable, TextRenderable, type CliRenderer } from "@opentui/core";
import type { SubagentEvent } from "../engines/types.ts";
import { C, G } from "./theme.ts";

interface Row {
  id: string;
  name: string;
  task?: string;
  activity?: string;
  status: NonNullable<SubagentEvent["status"]>;
  startedAt: number;
  endedAt?: number;
  lingerUntil?: number;
}

/** Finished agents stay visible this long, then leave the list. */
const LINGER_MS = 4000;
const singleLine = (value: string) => value.replace(/\s+/g, " ").trim();

function fit(value: string, width: number): string {
  if (width <= 0) return "";
  if (Bun.stringWidth(value) <= width) return value;
  let prefix = "";
  for (const char of value) {
    if (Bun.stringWidth(prefix + char) >= width) break;
    prefix += char;
  }
  return prefix.trimEnd() + "…";
}
/** CodeMax workers and provider-native subagents, shown under the prompt. */
export class SubagentPanel {
  readonly box: BoxRenderable;
  private rows = new Map<string, Row>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private teamRows?: Set<string>;

  constructor(private renderer: CliRenderer) {
    this.box = new BoxRenderable(renderer, { id: "subagents", width: "100%", flexShrink: 0, flexDirection: "column", paddingX: 1 });
    this.box.visible = false;
  }

  get running(): number {
    return [...this.rows.values()].filter((r) => r.status === "running").length;
  }

  update(e: SubagentEvent) {
    if (e.id.startsWith("worker:") && e.status === "running") this.teamRows?.add(e.id);
    const prev = this.rows.get(e.id);
    const row: Row = prev ?? { id: e.id, name: e.name || "agent", status: "running", startedAt: Date.now() };
    if (e.name) row.name = e.name;
    if (e.task) row.task = e.task;
    if (e.activity !== undefined) row.activity = e.activity;
    if (e.status) {
      if (e.status === "running" && row.endedAt) {
        row.startedAt = Date.now();
        row.endedAt = undefined;
        row.lingerUntil = undefined;
      }
      if (e.status !== "running" && row.status === "running") row.endedAt = Date.now();
      row.status = e.status;
    }
    this.rows.set(e.id, row);
    this.render();
  }

  /** Keep the team's finished rows through synthesis, then give them the normal linger. */
  setTeamRunning(running: boolean) {
    if (running) {
      this.teamRows = new Set();
    } else {
      const until = Date.now() + LINGER_MS;
      for (const id of this.teamRows ?? []) {
        const row = this.rows.get(id);
        if (row?.endedAt) row.lingerUntil = until;
      }
      this.teamRows = undefined;
    }
    this.render();
  }

  /** A lead turn ends its provider-native subagents. CodeMax owns its workers' lifetimes. */
  endNative(ok: boolean) {
    for (const r of this.rows.values()) if (r.id.startsWith("native:") && r.status === "running") {
      r.status = ok ? "done" : "failed";
      r.endedAt = Date.now();
    }
    this.render();
  }

  clear() {
    this.rows.clear();
    this.render();
  }

  render() {
    const now = Date.now();
    for (const [id, r] of this.rows) {
      if (r.endedAt && !this.teamRows?.has(id) && now > (r.lingerUntil ?? r.endedAt + LINGER_MS)) this.rows.delete(id);
    }
    for (const c of [...this.box.getChildren()]) c.destroyRecursively();
    const list = [...this.rows.values()];
    this.box.visible = list.length > 0;
    if (!list.length) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      return;
    }
    // Tick once a second for the elapsed times and to let finished rows leave.
    this.timer ??= setInterval(() => {
      try {
        this.render();
      } catch {
        /* never break the screen */
      }
    }, 1000);
    const running = this.running;
    this.box.add(new TextRenderable(this.renderer, { content: `Agents · ${running ? `${running} running` : `${list.length} finished`} · /workers for live output`, fg: running ? C.accent : C.dim, wrapMode: "none", truncate: true, width: "100%" } as any));
    const capacity = Math.max(1, Math.floor(this.renderer.height / 3));
    const shown = [...list.filter((r) => r.status === "running"), ...list.filter((r) => r.status !== "running")].slice(0, capacity);
    for (const r of shown) {
      const mark = r.status === "done" ? "✓" : r.status === "failed" ? "✗" : r.status === "stopped" ? "■" : G.bullet;
      const secs = Math.round(((r.endedAt ?? now) - r.startedAt) / 1000);
      const elapsed = `Elapsed ${secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`}`;
      const width = this.renderer.width - 2;
      const purpose = r.task ? ` · Purpose: ${singleLine(r.task)}` : "";
      const base = `  ${mark} ${fit(singleLine(r.name), width - Bun.stringWidth(elapsed) - 7)} · ${elapsed}`;
      const row = base + fit(purpose, width - Bun.stringWidth(base));
      const activity = r.status === "running" && r.activity ? ` · ${singleLine(r.activity)}` : "";
      const tail = width - Bun.stringWidth(row);
      this.box.add(new TextRenderable(this.renderer, { content: row + (tail >= 6 ? fit(activity, tail) : ""), fg: r.status === "failed" ? C.error : r.status !== "running" ? C.dim : undefined, wrapMode: "none", width: "100%" } as any));
    }
    if (list.length > shown.length) this.box.add(new TextRenderable(this.renderer, { content: `    + ${list.length - shown.length} more`, fg: C.dimmer, wrapMode: "none" } as any));
  }

  destroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
