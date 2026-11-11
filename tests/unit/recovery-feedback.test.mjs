// Unit tests for the typed recovery block (src/recovery-feedback.js).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { recoveryFeedbackText, instanceSelectionRecovery } from "../../src/recovery-feedback.js";

describe("recoveryFeedbackText", () => {
  test("wraps message and suggestions in one parseable JSON object", () => {
    const text = recoveryFeedbackText("m", [{ type: "RETRY", description: "d", parameters: { tool: "t" } }]);
    const parsed = JSON.parse(text);
    assert.equal(parsed.recovery_feedback.type, "RECOVERY_GUIDANCE");
    assert.equal(parsed.recovery_feedback.message, "m");
    assert.equal(parsed.recovery_feedback.suggestions[0].parameters.tool, "t");
  });

  test("rejects a suggestion type outside the fixed vocabulary", () => {
    assert.throws(() => recoveryFeedbackText("m", [{ type: "GUESS", description: "d", parameters: {} }]), /unknown suggestion type/);
  });
});

describe("instanceSelectionRecovery", () => {
  test("lists, selects, then retries the original tool", () => {
    const s = JSON.parse(instanceSelectionRecovery("unity_scene_info")).recovery_feedback.suggestions;
    assert.deepEqual(s.map((x) => x.parameters.tool), ["unity_list_instances", "unity_select_instance", "unity_scene_info"]);
    assert.match(s[1].args?.port ?? s[1].parameters.args.port, /chosen by the user/);
  });

  test("names the known ports when instances are passed", () => {
    const s = JSON.parse(instanceSelectionRecovery("x", [{ port: 7700 }, { port: 7701 }])).recovery_feedback.suggestions;
    assert.match(s[1].parameters.args.port, /7700, 7701/);
  });
});
