// Typed recovery hints for errors the model cannot fix by guessing.
//
// A prose error tells the model what went wrong; a typed list tells it the exact
// next calls. Shape from the "structure beats verbosity" paper vet
// (DevCrow knowledge/research/2026-11-09-vet-structure-beats-verbosity.md): when a
// tool rejects a call for a reason the model cannot infer, a `suggestions[]` with
// the literal fix beat a prose diagnosis on Claude models. The paper's headline
// lift is unreplicated, so the prose stays; this block rides beside it.

export const SUGGESTION_TYPES = Object.freeze(["CALL_FIRST", "RETRY", "TRY_DIFFERENT_TOOL"]);

/**
 * Build the JSON text block. Each suggestion is
 * { type: one of SUGGESTION_TYPES, description, parameters: { tool, args? } }.
 */
export function recoveryFeedbackText(message, suggestions) {
  for (const s of suggestions) {
    if (!SUGGESTION_TYPES.includes(s.type)) {
      throw new Error(`unknown suggestion type: ${s.type}`);
    }
  }
  return JSON.stringify({ recovery_feedback: { type: "RECOVERY_GUIDANCE", message, suggestions } });
}

/** Recovery for a call blocked because several Unity instances run and none is selected. */
export function instanceSelectionRecovery(originalTool, instances = []) {
  const ports = instances.map((i) => i.port).filter((p) => typeof p === "number");
  const selectArgs = ports.length > 0 ? { port: `<one of ${ports.join(", ")}, chosen by the user>` } : { port: "<from unity_list_instances, chosen by the user>" };
  return recoveryFeedbackText("Multiple Unity instances are running and none is selected.", [
    { type: "CALL_FIRST", description: "List the running instances", parameters: { tool: "unity_list_instances" } },
    { type: "CALL_FIRST", description: "Ask the user which instance, then select it", parameters: { tool: "unity_select_instance", args: selectArgs } },
    { type: "RETRY", description: "Retry the original call", parameters: { tool: originalTool } },
  ]);
}
