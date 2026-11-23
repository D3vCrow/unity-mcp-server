// AnkleBreaker Unity MCP — Two-tier tool system
// Reduces the exposed tool count to avoid overwhelming MCP clients.
//
// Core tools: Always exposed as individual MCP tools (~60 tools)
// Advanced tools: Accessed via unity_advanced_tool (200+ tools)
//
// Why: MCP clients like Claude Cowork silently fail when a server
// exposes too many tools (our 268 tools / 125KB response was ~5x
// larger than working servers). This keeps us under the safe limit.
//
// Lazy loading: Advanced tools support dynamic dispatch. If a tool
// isn't in the cached map, the route is derived from the tool name
// (unity_terrain_list → terrain/list) and called directly via sendCommand.
// This means new tools added to the C# plugin work immediately without
// restarting the MCP server.

import { randomBytes, createHash } from "crypto";
import { sendCommand } from "./unity-editor-bridge.js";
import { formatResult, firstSentence, toolErrorText } from "./response-format.js";
import { isUnknownRouteResult } from "./capabilities.js";

/**
 * Explicit route overrides for tools whose API endpoints
 * don't follow the standard name → route derivation pattern.
 * E.g. unity_mppm_* tools use "scenario/*" endpoints on the C# side.
 */
const ROUTE_OVERRIDES = {
  unity_mppm_list_scenarios: "scenario/list",
  unity_mppm_status: "scenario/status",
  unity_mppm_activate_scenario: "scenario/activate",
  unity_mppm_start: "scenario/start",
  unity_mppm_stop: "scenario/stop",
  unity_mppm_info: "scenario/info",
  unity_mppm_list_players: "mppm/list-players",
  unity_mppm_activate_player: "mppm/activate-player",
  unity_mppm_deactivate_player: "mppm/deactivate-player",
  // Core tools whose name → route derivation doesn't match their real endpoint.
  // unity_advanced_tool doubles as a pass-through proxy for core tools (useful when a
  // client's cached schema predates a new parameter), and that lazy path derives the
  // route from the name — every mismatch below made such calls fail with unknown-route.
  // (unity_queue_info stays out: /api/queue/info is a special non-queue endpoint.)
  unity_editor_ping: "ping",
  unity_scene_stats: "search/scene-stats",
  unity_gameobject_duplicate: "prefab/duplicate",
  unity_gameobject_set_active: "prefab/set-active",
  unity_gameobject_reparent: "prefab/reparent",
  unity_execute_code: "editor/execute-code",
  unity_execute_menu_item: "editor/execute-menu-item",
  unity_material_create: "asset/create-material",
  unity_play_mode: "editor/play-mode",
  unity_get_compilation_errors: "compilation/errors",
  unity_set_object_reference: "prefab/set-object-reference",
  unity_agent_log: "agents/log",
};

// Names the lazy route derivation accepts. Without this, a name such as
// "unity_x_../editor/execute-code" would derive an arbitrary bridge path.
const TOOL_NAME_PATTERN = /^unity_[a-z0-9]+(_[a-z0-9]+)+$/;

/**
 * Derive an HTTP route from a tool name.
 * unity_terrain_raise_lower → terrain/raise-lower
 * unity_animation_create_clip → animation/create-clip
 */
function toolNameToRoute(toolName) {
  // Check explicit overrides first (for tools whose API routes don't match their name)
  if (Object.hasOwn(ROUTE_OVERRIDES, toolName)) return ROUTE_OVERRIDES[toolName];
  if (typeof toolName !== "string" || !TOOL_NAME_PATTERN.test(toolName)) return null;

  // Remove unity_ prefix
  const withoutPrefix = toolName.replace(/^unity_/, "");
  // Split into parts: first part is category, rest is action
  const parts = withoutPrefix.split("_");
  if (parts.length < 2) return null;
  const category = parts[0];
  const action = parts.slice(1).join("-");
  return `${category}/${action}`;
}

// Both sides of the merge brought their own edit-distance helper and their own
// did-you-mean function (nearestToolNames here, suggestSimilarTools below). The two
// levenshtein implementations were equivalent, so this one is dropped and both
// callers share the surviving definition further down.

/**
 * Return up to `limit` known tool names closest to `name` (did-you-mean),
 * within a sane edit-distance threshold so a wild miss yields no suggestion.
 */
function nearestToolNames(name, knownNames, limit = 3) {
  const threshold = Math.max(3, Math.floor(name.length / 3));
  return knownNames
    .map((n) => ({ n, d: levenshtein(name, n) }))
    .filter((x) => x.d <= threshold)
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => x.n);
}

// ─── Core tool names (always exposed individually) ───
// Personal trim (fork-only, not an upstream PR): started at the 17 tools covering ~91%
// of a 15-session / 944-call audit (Thrion Arena Multiplayer Update, 2026-03 → 2026-04),
// then grew back to 43 as later merges restored the capture, package, undo and search
// families. Upstream's core tier is 69.
// All other tools remain reachable via unity_advanced_tool (with lazy route fallback).
const CORE_TOOLS = new Set([
  // Connection & state
  "unity_editor_ping",
  "unity_editor_state",

  // Scene
  "unity_scene_info",
  "unity_scene_hierarchy",
  "unity_scene_save",

  // GameObject
  "unity_gameobject_info",

  // Components
  "unity_component_add",
  "unity_component_set_property",
  "unity_component_get_properties",
  "unity_component_set_reference",

  // Code execution & console
  "unity_execute_code",
  "unity_console_log",

  // Play & editor actions
  "unity_play_mode",
  "unity_execute_menu_item",
  "unity_undo",
  "unity_undo_last",
  "unity_redo",
  "unity_undo_history",

  // Selection & search
  "unity_selection_get",
  "unity_selection_set",
  "unity_selection_focus_scene_view",
  "unity_selection_find_by_type",
  "unity_search_by_component",
  "unity_search_by_tag",
  "unity_search_by_layer",
  "unity_search_by_name",
  "unity_search_assets",
  "unity_search_missing_references",

  // Screenshots & capture
  "unity_screenshot_game",
  "unity_screenshot_scene",
  "unity_screenshot_editor_window",
  "unity_graphics_scene_capture",
  "unity_graphics_game_capture",

  // Prefab basics
  "unity_prefab_info",
  "unity_set_object_reference",

  // Packages
  "unity_packages_list",
  "unity_packages_add",
  "unity_packages_remove",
  "unity_packages_search",
  "unity_packages_info",

  // Queue & agents
  "unity_queue_info",
  "unity_agents_list",
  "unity_agent_log",
]);

/**
 * Levenshtein distance (iterative two-row) — powers "did you mean" suggestions
 * for mistyped advanced tool names. (Idea credit: community PR #31 by D3vCrow.)
 */
function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        prev[j] + 1,
        current[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = current;
  }
  return prev[b.length];
}

/** Closest tool names within a sane edit distance, best first (max 3). */
function suggestSimilarTools(input, candidates) {
  const scored = [];
  for (const name of candidates) {
    const distance = levenshtein(input, name);
    if (distance <= 5) scored.push({ name, distance });
  }
  scored.sort((a, b) => a.distance - b.distance);
  return scored.slice(0, 3).map((s) => s.name);
}

/**
 * Exposed tools that can destroy or overwrite work. unity_advanced_tool is here because it
 * proxies every advanced tool, deletes included — a per-tool label never reaches the client
 * through it. execute_code / execute_menu_item run arbitrary actions.
 */
const DESTRUCTIVE_TOOLS = new Set([
  "unity_advanced_tool",
  "unity_execute_code",
  "unity_execute_menu_item",
  "unity_scene_save",
]);
const DESTRUCTIVE_NAME = /_(delete|remove|destroy|clear|reset|uninstall)(_|$)/;

/**
 * MCP tool annotations for an exposed tool, or undefined. Only ever tightens: marks a tool
 * destructive so the client can ask before running it. Never sets readOnlyHint: true — a
 * wrong read-only label would let a client skip a confirm the tool needed.
 */
export function toolAnnotations(name) {
  if (DESTRUCTIVE_TOOLS.has(name) || DESTRUCTIVE_NAME.test(name)) {
    return { readOnlyHint: false, destructiveHint: true };
  }
  return undefined;
}

// ─── Server-side confirm for destructive proxy calls ───
// destructiveHint is a label a client may ignore, so the proxy enforces its own gate: a
// destructive-named tool first returns a preview plus a one-time token bound to the exact
// tool + params, and only a second call presenting that token runs it. The token is minted
// here, never accepted from anywhere else, and dies on use or after CONFIRM_TTL_MS.
const CONFIRM_TTL_MS = 5 * 60 * 1000;
const pendingConfirms = new Map(); // token -> { tool, digest, expires }

// Write tools this fork trimmed out of core. The proxy is their only route, so a client's
// per-tool approval never reaches them, and a written script can run code once Unity
// compiles it. They take the same token as destructive tools. Routes are compared as well
// as names, so an alias such as unity_prefab_duplicate cannot walk around the gate.
const CONFIRM_WRITE_ROUTES = new Map([
  ["asset/create-prefab", "unity_asset_create_prefab"],
  ["asset/import", "unity_asset_import"],
  ["asset/instantiate-prefab", "unity_asset_instantiate_prefab"],
  ["asset/create-material", "unity_material_create"],
  ["build/start", "unity_build"],
  ["component/batch-wire", "unity_component_batch_wire"],
  ["gameobject/create", "unity_gameobject_create"],
  ["gameobject/set-transform", "unity_gameobject_set_transform"],
  ["prefab/duplicate", "unity_gameobject_duplicate"],
  ["prefab/reparent", "unity_gameobject_reparent"],
  ["prefab/set-active", "unity_gameobject_set_active"],
  ["renderer/set-material", "unity_renderer_set_material"],
  ["scene/new", "unity_scene_new"],
  ["scene/open", "unity_scene_open"],
  ["script/create", "unity_script_create"],
  ["script/update", "unity_script_update"],
]);
const CONFIRM_WRITE_TOOLS = new Set(CONFIRM_WRITE_ROUTES.values());

function needsConfirm(tool) {
  return DESTRUCTIVE_NAME.test(tool) || CONFIRM_WRITE_TOOLS.has(tool) ||
    CONFIRM_WRITE_ROUTES.has(toolNameToRoute(tool));
}

// A script body would otherwise be echoed whole in every preview. The token still binds
// the full params, so the confirmed call must resend them unchanged.
const PREVIEW_CHARS = 2000;

function previewParams(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return params;
  return Object.fromEntries(Object.entries(params).map(([k, v]) => [
    k,
    typeof v === "string" && v.length > PREVIEW_CHARS
      ? `${v.slice(0, PREVIEW_CHARS)}... [shortened, ${v.length} chars in total]`
      : v,
  ]));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function callDigest(tool, params) {
  return createHash("sha256").update(`${tool}\n${canonicalJson(params)}`).digest("hex");
}

/** Returns null when the call may run, or the preview/refusal text to send back instead. */
export function checkDestructiveConfirm(tool, params, confirmToken, now = Date.now()) {
  if (!needsConfirm(tool)) return null;
  for (const [t, p] of pendingConfirms) if (p.expires <= now) pendingConfirms.delete(t);

  const digest = callDigest(tool, params);
  if (confirmToken !== undefined) {
    const pending = pendingConfirms.get(confirmToken);
    pendingConfirms.delete(confirmToken);
    if (pending && pending.tool === tool && pending.digest === digest) return null;
    return JSON.stringify({
      error: "confirm_token_rejected",
      message:
        "The confirm_token is unknown, expired, already used, or was issued for a different tool or different params. " +
        "Call again without confirm_token to get a fresh preview.",
    });
  }

  const token = randomBytes(12).toString("hex");
  pendingConfirms.set(token, { tool, digest, expires: now + CONFIRM_TTL_MS });
  return JSON.stringify({
    confirmation_required: true,
    tool,
    params: previewParams(params),
    message:
      `${tool} ${DESTRUCTIVE_NAME.test(tool) ? "is destructive" : "writes to the project"} and was NOT run. Show this to the user and ask before continuing. ` +
      "To run it, call unity_advanced_tool again with the same tool and params plus this confirm_token (single use, 5 minutes).",
    confirm_token: token,
  });
}

// ─── Proxy refusal for core write routes ───
// Clients approve tools by name, so an always-allowed unity_advanced_tool must not run a
// core write the user gates (unity_execute_code above all). Routes are compared, not
// names: unity_editor_execute_code and unity_undo_perform reach the same endpoints as
// unity_execute_code and unity_undo. The list is explicit because unity_undo and
// unity_redo have no name-derived route. Read-only core tools stay proxied.
const CORE_WRITE_ROUTES = new Map([
  ["scene/save", "unity_scene_save"],
  ["component/add", "unity_component_add"],
  ["component/set-property", "unity_component_set_property"],
  ["component/set-reference", "unity_component_set_reference"],
  ["editor/execute-code", "unity_execute_code"],
  ["editor/execute-menu-item", "unity_execute_menu_item"],
  ["editor/play-mode", "unity_play_mode"],
  ["undo/perform", "unity_undo"],
  ["undo/last", "unity_undo_last"],
  ["undo/redo", "unity_redo"],
  ["selection/set", "unity_selection_set"],
  ["selection/focus-scene-view", "unity_selection_focus_scene_view"],
  ["prefab/set-object-reference", "unity_set_object_reference"],
  ["packages/add", "unity_packages_add"],
  ["packages/remove", "unity_packages_remove"],
]);

/** Returns null when the proxy may call this lazy route, or the refusal to send back. */
export function proxyRouteRefusal(tool, route) {
  if (!route) return null;
  // queue/submit carries an inner route, so in legacy transport it reaches execute-code.
  if (route.startsWith("queue/") && route !== "queue/info") {
    return formatResult({
      error: `"${tool}" targets ${route}. unity_advanced_tool does not proxy queue routes.`,
    });
  }
  const coreTool = CORE_WRITE_ROUTES.get(route);
  if (!coreTool) return null;
  return formatResult({
    error: `"${tool}" targets ${route}, the route of core tool ${coreTool}. Call ${coreTool} directly: unity_advanced_tool only proxies read-only core tools.`,
    coreTool,
  });
}

/**
 * Split a flat tool array into { core, advanced }.
 * Also generates the meta-tools for accessing advanced tools.
 */
export function splitToolTiers(allEditorTools) {
  const core = [];
  const advanced = [];

  for (const tool of allEditorTools) {
    if (CORE_TOOLS.has(tool.name)) {
      core.push(tool);
    } else {
      advanced.push(tool);
    }
  }

  // Group advanced tools by category for the catalog
  const categories = {};
  for (const t of advanced) {
    // Extract category from tool name: unity_animation_create_clip → animation
    const parts = t.name.replace(/^unity_/, "").split("_");
    const cat = parts[0];
    if (!categories[cat]) categories[cat] = [];
    categories[cat].push(t.name);
  }

  // Build the handler map for quick lookup
  const advancedMap = new Map();
  for (const t of advanced) {
    advancedMap.set(t.name, t);
  }

  // Core tools by name, for search/tool lookups that land on a directly-exposed tool.
  const coreMap = new Map();
  for (const t of core) {
    coreMap.set(t.name, t);
  }

  // ─── Meta-tools ───
  //
  // Three-level lazy discovery, cheapest first — so finding one tool never costs a
  // full-catalog or full-schema dump:
  //   1. no args        → category names + counts (~0.7KB)
  //   2. search/category → tool names + one-line brief + parameter names (~1-3KB)
  //   3. tool           → ONE tool's complete parameter schema
  // (The old behavior — every name in the catalog, every schema in a category view —
  // cost 10-22KB per discovery call; includeSchemas:true restores it on demand.)

  const catalogTool = {
    name: "unity_list_advanced_tools",
    description:
      "Discover advanced Unity tools (execute them via unity_advanced_tool) without loading full schemas: " +
      "search=keywords → matching tools; category=name → its tools with parameter names; " +
      "tool=name → that tool's full parameter schema; no args → all category names with counts " +
      "(e.g. animation, terrain, shadergraph, probuilder, uma, physics, lighting, ui, …).",
    inputSchema: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description: 'Keywords, e.g. "terrain raise". Every word must match a tool\'s name, category, or description.',
        },
        category: {
          type: "string",
          description: "Category name → its tools with brief + parameter names.",
        },
        tool: {
          type: "string",
          description: "Exact tool name → its full parameter schema.",
        },
        includeSchemas: {
          type: "boolean",
          description: "With category: full schemas for every tool (large — prefer tool= for one).",
        },
      },
    },
    handler: async ({ search, category, tool, includeSchemas } = {}) => {
      // Validate the string filters up front — a client that doesn't enforce the schema
      // (e.g. sends category:123) would otherwise hit a raw TypeError on .toLowerCase().
      for (const [k, v] of [["search", search], ["category", category], ["tool", tool]]) {
        if (v !== undefined && typeof v !== "string") {
          return formatResult({ error: `'${k}' must be a string (got ${typeof v}).` });
        }
      }

      // Fetch dynamic routes from the Unity plugin so lazy-loadable tools (added to the
      // C# plugin after this server started) are discoverable in every view.
      let dynamicRoutes = null;
      try {
        dynamicRoutes = await sendCommand("_meta/routes", {});
      } catch (_) {
        // Plugin might not support _meta/routes yet, use cached list only
      }

      // Dynamic-only tool names (not cached, not core), grouped and flat.
      const mergedCategories = { ...categories };
      const dynamicNames = new Set();

      // The bridge wraps results as { success, data } — the route list lives in data.routes.
      // (Top-level .routes kept as a fallback for legacy sync payload shapes.)
      const dynamicRouteList = dynamicRoutes?.data?.routes || dynamicRoutes?.routes;
      if (Array.isArray(dynamicRouteList)) {
        for (const route of dynamicRouteList) {
          // Convert route to tool name: terrain/list → unity_terrain_list
          const toolName = "unity_" + route.replace(/\//g, "_").replace(/-/g, "_");
          const cat = route.split("/")[0];

          // Skip if already in our cached map
          if (advancedMap.has(toolName) || CORE_TOOLS.has(toolName)) continue;

          if (!mergedCategories[cat]) mergedCategories[cat] = [];
          if (!mergedCategories[cat].includes(toolName)) {
            mergedCategories[cat].push(toolName);
            dynamicNames.add(toolName);
          }
        }
      }

      const categoryOf = (name) => name.replace(/^unity_/, "").split("_")[0];

      // ── Level 3: one tool's full definition ──
      if (tool) {
        const cached = advancedMap.get(tool);
        if (cached) {
          return formatResult({
            name: cached.name,
            category: categoryOf(cached.name),
            description: cached.description,
            inputSchema: cached.inputSchema,
          });
        }
        const coreTool = coreMap.get(tool);
        if (coreTool) {
          return formatResult({
            name: coreTool.name,
            core: true,
            description: coreTool.description,
            inputSchema: coreTool.inputSchema,
            note: "Core tool — call it directly, not via unity_advanced_tool.",
          });
        }
        if (dynamicNames.has(tool)) {
          return formatResult({
            name: tool,
            dynamic: true,
            route: toolNameToRoute(tool),
            note: "Lazy tool from the Unity plugin — no cached schema on this server; call it via unity_advanced_tool and the plugin validates parameters.",
          });
        }
        const suggestions = suggestSimilarTools(tool, [...advancedMap.keys(), ...CORE_TOOLS, ...dynamicNames]);
        const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
        return formatResult({ error: `Unknown tool "${tool}".${hint}` });
      }

      // ── Level 2a: keyword search across everything ──
      if (search) {
        const tokens = search.toLowerCase().split(/\s+/).filter(Boolean);
        const candidates = [];
        for (const t of advanced)
          candidates.push({ name: t.name, category: categoryOf(t.name), description: t.description || "" });
        for (const t of core)
          candidates.push({ name: t.name, category: "core", description: t.description || "", core: true });
        for (const name of dynamicNames)
          candidates.push({ name, category: categoryOf(name), description: "", dynamic: true });

        const matches = [];
        for (const c of candidates) {
          if (category && c.category !== category.toLowerCase()) continue;
          const nameText = c.name.toLowerCase();
          const blob = `${nameText} ${c.category} ${c.description.toLowerCase()}`;
          if (!tokens.every((tok) => blob.includes(tok))) continue;
          // Rank name hits above description-only hits.
          const rank = tokens.every((tok) => nameText.includes(tok)) ? 0 : 1;
          matches.push({ rank, c });
        }
        matches.sort((a, b) => a.rank - b.rank || a.c.name.localeCompare(b.c.name));

        const results = matches.slice(0, 20).map(({ c }) => {
          const entry = { name: c.name, category: c.category };
          const brief = firstSentence(c.description);
          if (brief) entry.brief = brief;
          if (c.core) entry.core = true;
          if (c.dynamic) entry.dynamic = true;
          return entry;
        });
        return formatResult({
          totalMatches: matches.length,
          results,
          hint: matches.length === 0
            ? "No tools matched. Try fewer or shorter keywords, or call with no arguments for category counts."
            : "tool=<name> returns a tool's full parameter schema.",
        });
      }

      // ── Level 2b: one category's tools with brief + parameter names ──
      if (category) {
        const cat = category.toLowerCase();
        const matching = advanced.filter((t) => categoryOf(t.name) === cat);
        const dynamicOnly = (mergedCategories[cat] || []).filter((name) => dynamicNames.has(name));

        if (matching.length === 0 && dynamicOnly.length === 0) {
          return `No advanced tools found for category "${category}". Available categories: ${Object.keys(mergedCategories).sort().join(", ")}`;
        }

        // includeSchemas restores the old full-schema echo for one-round-trip callers.
        if (includeSchemas === true) {
          const all = [
            ...matching.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
            ...dynamicOnly.map((name) => ({ name, description: "(lazy-loaded from Unity plugin)" })),
          ];
          return formatResult(all);
        }

        const all = [
          ...matching.map((t) => {
            const entry = { name: t.name, brief: firstSentence(t.description) };
            const params = Object.keys(t.inputSchema?.properties || {});
            if (params.length > 0) entry.params = params;
            const required = t.inputSchema?.required;
            if (Array.isArray(required) && required.length > 0) entry.required = required;
            return entry;
          }),
          ...dynamicOnly.map((name) => ({ name, dynamic: true })),
        ];
        return formatResult({
          category: cat,
          count: all.length,
          tools: all,
          hint: "tool=<name> returns a tool's full parameter schema; includeSchemas=true returns all of them.",
        });
      }

      // ── Level 1: category counts only ──
      const counts = {};
      for (const cat of Object.keys(mergedCategories).sort()) {
        counts[cat] = mergedCategories[cat].length;
      }
      return formatResult({
        totalAdvancedTools: advanced.length + dynamicNames.size,
        dynamicTools: dynamicNames.size,
        categories: counts,
        hint: "Drill down: search=<keywords>, category=<name> (tools + param names), tool=<name> (full schema).",
      });
    },
  };

  const advancedTool = {
    name: "unity_advanced_tool",
    description:
      `Execute an advanced Unity tool by name (${advanced.length} cached + plugin lazy-loaded; ` +
      "discover names via unity_list_advanced_tools search=/category=, parameters via tool=).",
    inputSchema: {
      type: "object",
      properties: {
        tool: {
          type: "string",
          description:
            'The tool name to execute (e.g. "unity_animation_create_controller", "unity_shadergraph_create")',
        },
        params: {
          type: "object",
          description:
            "Parameters to pass to the tool. Call unity_list_advanced_tools with the tool's category to see its inputSchema (required params + allowed values).",
          additionalProperties: true,
        },
        confirm_token: {
          type: "string",
          description:
            "Only for gated tools (delete/remove/clear/reset, plus script, asset, scene, build and GameObject writes): the token a previous call returned in its preview. Never invent one.",
        },
      },
      required: ["tool"],
    },
    handler: async ({ tool, params, confirm_token } = {}) => {
      if (!tool) {
        return "Error: 'tool' parameter is required. Use unity_list_advanced_tools to see available tools.";
      }

      const targetTool = advancedMap.get(tool);
      if (!targetTool) {
        const refusal = proxyRouteRefusal(tool, toolNameToRoute(tool));
        if (refusal) return refusal;
      }

      const confirmGate = checkDestructiveConfirm(tool, params || {}, confirm_token);
      if (confirmGate) return confirmGate;

      if (targetTool) {
        return await targetTool.handler(params || {});
      }

      // Did-you-mean over known cached tool names (WIN F): a typo'd tool name
      // otherwise falls through to a derived lazy route and fails with an opaque
      // bridge 404. Suggesting near names lets the agent self-correct in one hop.
      const knownNames = [...advancedMap.keys(), ...CORE_TOOLS];
      const didYouMean = nearestToolNames(tool, knownNames);
      const suggestion =
        didYouMean.length > 0 ? ` Did you mean: ${didYouMean.join(", ")}?` : "";

      // ─── Lazy loading fallback ───
      // Tool not in cached map — derive the route from the name and call Unity directly.
      // This allows new tools added to the C# plugin to work without restarting the MCP server.
      const route = toolNameToRoute(tool);
      if (route) {
        try {
          // Log to stderr, not stdout — stdout carries the MCP JSON-RPC transport.
          console.error(`[MCP] Lazy-loading tool "${tool}" via route "${route}"`);
          const result = await sendCommand(route, params || {});
          // Only an UNKNOWN-ROUTE failure means a probable typo — suggest close names.
          // A legit failure from a correctly-named tool (e.g. "no terrain in scene")
          // must not get an irrelevant name suggestion bolted on.
          if (isUnknownRouteResult(result)) {
            const suggestions = suggestSimilarTools(tool, [...advancedMap.keys(), ...CORE_TOOLS]);
            if (suggestions.length > 0) {
              return formatResult({ ...result, hint: `Did you mean: ${suggestions.join(", ")}?` });
            }
          }
          return formatResult(result);
        } catch (err) {
          return toolErrorText(
            `lazy-route-failed ("${tool}" via "${route}")`,
            err,
            `.${suggestion}`
          );
        }
      }

      const suggestions = suggestSimilarTools(tool, [...advancedMap.keys(), ...CORE_TOOLS]);
      const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      return `Error: Unknown tool "${tool}".${hint} Use unity_list_advanced_tools to see available tools.`;
    },
  };

  return {
    coreTools: core,
    metaTools: [catalogTool, advancedTool],
    advancedCount: advanced.length,
    coreCount: core.length,
  };
}
