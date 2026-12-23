import Anthropic from "@anthropic-ai/sdk";
import { getTemplate } from "@zsite/core";
import { describe, expect, it } from "vitest";
import { editSite } from "../agent";
import { AgentError } from "../errors";
import { anthropicProvider } from "./anthropic";

const tree = () => getTemplate("store-classic").build({ businessName: "Demo Mobiles" });
const context = { businessName: "Demo Mobiles", siteKind: "store" as const, categories: [], productCount: 0, catalogueSource: null };

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
type Reply = { stop: string; content: Block[] } | { status: number; type: string; message: string };

/** The real SDK client over a scripted network: replies in order, every request body recorded. */
function fakeClaude(replies: Reply[]) {
  const requests: any[] = [];
  const client = new Anthropic({
    apiKey: "test-key",
    maxRetries: 0,
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const next = replies.shift();
      if (!next) throw new Error("no more scripted replies");
      if ("status" in next) {
        return Response.json({ type: "error", error: { type: next.type, message: next.message } }, { status: next.status });
      }
      const events: Record<string, unknown>[] = [
        {
          type: "message_start",
          message: {
            id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5", content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 30, cache_read_input_tokens: 50 },
          },
        },
        ...next.content.flatMap((b, index) => [
          { type: "content_block_start", index, content_block: b.type === "text" ? { type: "text", text: "" } : { ...b, input: {} } },
          {
            type: "content_block_delta",
            index,
            delta: b.type === "text" ? { type: "text_delta", text: b.text } : { type: "input_json_delta", partial_json: JSON.stringify(b.input) },
          },
          { type: "content_block_stop", index },
        ]),
        { type: "message_delta", delta: { stop_reason: next.stop, stop_sequence: null }, usage: { output_tokens: 20 } },
        { type: "message_stop" },
      ];
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { runner: anthropicProvider({ client }), requests };
}

const call = (id: string, name: string, input: unknown): Block => ({ type: "tool_use", id, name, input });
const teal = call("t1", "set_theme", { colors: { primary: "#0f766e" } });
const edit = (runner: ReturnType<typeof fakeClaude>["runner"], more = {}) =>
  editSite({ tree: tree(), prompt: "Teal theme", context, provider: "anthropic", runner, ...more });

describe("anthropic provider (tool runner)", () => {
  it("runs tool calls, feeds results back in order, and returns the edited tree", async () => {
    const { runner, requests } = fakeClaude([
      { stop: "tool_use", content: [teal, call("t2", "add_section", { page: "/", type: "faq", props: { heading: "Delivery", items: [{ question: "How fast?", answer: "Two days." }] } })] },
      { stop: "end_turn", content: [{ type: "text", text: "Teal theme and a delivery FAQ." }] },
    ]);
    const result = await edit(runner);
    expect(result.tree.theme.colors.primary).toBe("#0f766e");
    expect(result.operations).toHaveLength(2);
    expect(result.summary).toBe("Teal theme and a delivery FAQ.");
    // Cache writes count as input: (100 + 30) for each of the two requests.
    expect(result.usage).toEqual({ input_tokens: 260, output_tokens: 40, cache_read_input_tokens: 100, requests: 2 });
    expect(requests[0]).toMatchObject({ model: "claude-opus-5", stream: true });
    expect(requests[0].tools.every((t: { input_schema: { type: string } }) => t.input_schema.type === "object")).toBe(true);
    expect(requests[1].messages.at(-1).content.map((b: { tool_use_id: string }) => b.tool_use_id)).toEqual(["t1", "t2"]);
  });

  it("returns a failed tool call to the model instead of failing the edit", async () => {
    const { runner, requests } = fakeClaude([
      { stop: "tool_use", content: [call("bad", "add_section", { page: "/", type: "nonsense", props: {} })] },
      { stop: "tool_use", content: [teal] },
      { stop: "end_turn", content: [{ type: "text", text: "Teal." }] },
    ]);
    expect((await edit(runner)).operations).toHaveLength(1);
    expect(requests[1].messages.at(-1).content[0]).toMatchObject({ tool_use_id: "bad", is_error: true });
  });

  it("does not save an edit that was cut off", async () => {
    const { runner } = fakeClaude([
      { stop: "tool_use", content: [teal] },
      { stop: "max_tokens", content: [{ type: "text", text: "Now I will" }] },
    ]);
    await expect(edit(runner)).rejects.toThrow(/cut off/);
  });

  it("uses the default Claude model when the configured id is not one of Claude's", async () => {
    const { runner, requests } = fakeClaude([
      { status: 404, type: "not_found_error", message: "model: global.moonshotai.kimi-k3" },
      { stop: "tool_use", content: [teal] },
      { stop: "end_turn", content: [{ type: "text", text: "Teal." }] },
    ]);
    await edit(runner, { model: "global.moonshotai.kimi-k3" });
    expect(requests.map((r) => r.model)).toEqual(["global.moonshotai.kimi-k3", "claude-opus-5", "claude-opus-5"]);
  });

  it("says so when the key is wrong", async () => {
    const { runner } = fakeClaude([{ status: 401, type: "authentication_error", message: "invalid x-api-key" }]);
    const err = await edit(runner).catch((e) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect(err.message).toMatch(/ANTHROPIC_API_KEY/);
  });
});
