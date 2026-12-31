# dsh-agent-context

A deterministic context-window engine for **DeepSeek Harness 0.4.0-rc.2**. It replaces the complete paired conversation after the system head with current runtime state and recovery navigation. It makes no summarization call and carries no conversation tail, note bodies, or handoff text into the new window.

Forked from [athif23/dsh-context-rollover](https://github.com/athif23/dsh-context-rollover) at `d74876a90968bd5498b5af0bcc2f327c3131f007`. The original MIT copyright and license remain in [LICENSE](LICENSE). Context guidance and recovery descriptions use the approved adaptations of [OpenAI Codex](https://github.com/openai/codex) commit `464add49587a7cb6032d5ab04faa8a1585947853`; original/adapted golden fixtures are in `tests/prompts/`.

## Install and lifecycle

Use Node.js `^24.22.3 || >=26.13.1`, Cordis `~4.3.0`, and Schemastery `~3.21.0`. This repository publishes a prebuilt npm tarball. Install a **fixed release URL**, or unpack a development `pnpm pack` artifact into a normal local directory and install that directory through your host's bundle manager. A local `.tgz` is not a directory. Record the release commit and SHA-256; never replace an existing release asset.

The bundle patch mounts one isolated compaction owner with `modelSurface: always`. It does not disable host compaction, change web presets, or bundle a second DSH/Cordis runtime. The host owns activation, scoped disposal, idle synchronization, and fallback when the bundle is disabled. Package replacement may require a host restart. Disabling does not delete notes or original session events.

```yaml
- insert:
    - id: agent-context
      name: dsh-agent-context
      isolate:
        compaction: true
      config:
        modelSurface: always
```

Use the host's `plugin_manager` bundle operations when available. Installing the files is distinct from successfully mounting the service and tools. Native consumers may mount the default exported engine in an isolated Agent scope directly.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `modelSurface` | `auto` | `always` mounts four tools and guidance even when a preset roster exists. `auto` defers model-surface registration in roster deployments. |
| `outputReserveTokens` | `min(32768, floor(C * 0.25))` | Budget-only output reserve when the resolved request has no maxTokens; does not alter the provider request. |
| `bufferTokens` | `min(16384, floor(H * 0.15))` | Positive integer fallback reserve, B. |
| `reminderTokens` | `min(6144, floor(W * 0.1))` | Positive integer reminder distance, R. |
| `models` | `{}` | Exact `provider:model` keys with optional `outputReserveTokens` / `bufferTokens` / `reminderTokens` overrides. |

The effective model context window is C; an explicit resolved request-header `maxTokens` is the output reserve O (including adapter defaults). When the request legitimately has no cap, O uses the configured budget-only reserve or the table default. Internal budget diagnostics label `output_reserve_source` as `request-maxTokens` or `policy-estimate`; the latter does not claim to know the provider output limit. H = C − O; W = H − B. Configuration must satisfy `0 < R < W < H`. Missing C, invalid explicit caps/reserves and fixed input that cannot fit W are explicit errors. Before the first resolved request exists, the engine leaves ordinary first-step admission to DSH. A budget tool call before any request reports `tokens_left: null`; subsequent budget reads are estimates, not provider token counts.

At W − R the engine sends one reminder per window. At W it first calls the host's public `toolResultPruner.pruneSession()` when available and remeasures the same pending request. If pressure remains, it sends one save-notes fallback with current committed references at W or resets at H. Provider overflow applies native pruning before the existing reset at a safe native boundary. Explicit `new_context` and manual resets remain explicit resets. The plugin reuses the host pruner's configuration and durable source-preserving replacements; it does not implement another truncation algorithm or change the host's per-result spill policy. Without that optional host service, the previous budget/reset behavior remains. Reminder/fallback delivery is reconstructed from the durable log after restart. Multiple windows may occur in one turn. A fixed-only context cannot keep resetting without conversational progress.

## Model tools

- `new_context({})`: records a request for the next paired safe boundary. The result is `requested`, not a claim that compaction already succeeded.
- `get_context_remaining({})`: returns only `{tokens_left, estimated: true}` and renders a short estimated-budget sentence. No reference query is needed to save Notes.
- `notes({action, ...})`: `list`, `read`, `search`, `write`, `append` within the owning Agent session.
- `history({action, ...})`: `list_windows`, `list_items`, `search`, `read` for messages that have left the active surface.

### Notes

Storage is `<DSH home>/agent-context/<encoded-agent-id>/<encoded-session-id>/notes`. Agent identity here is the public DSH session-backed `Agent.id`, not a Nano business-agent name or a parsed preset identifier. Host `DSH_HOME` determines the home; tools cannot choose another Agent, session, or root. Fresh/fork sessions have their own namespace. This version does not migrate the upstream store.

`list` and `search` accept `path_prefix`, `limit` (20, maximum 100), and `cursor`. Listing returns path, UTF-8 byte size, mtime and `next_cursor`, sorted by descending mtime then path. Search is a case-sensitive literal substring search with bounded line snippets.

`read` accepts `path`, inclusive `start_line` (1 by default), `end_line`, `offset_chars` within the starting line, and `max_chars` (12000, maximum 20000). It returns content, `truncated`, `next_line`, and `next_offset_chars`, so even a single oversized line is recoverable. Character offsets count Unicode code points.

`write` atomically replaces a file; `append` appends exactly the supplied text and creates a missing file. Same-file writes serialize. Both return only after the mutation succeeds. Files are limited to 1,000,000 UTF-8 bytes. Invalid relative paths, symbolic links, missing reads, invalid slices, and oversized writes fail explicitly. This is a trusted local plugin's file boundary, not an OS sandbox.

Automatic hints contain at most five recent paths and 4000 UTF-8 bytes; bodies are available only through explicit reads.

### History and references

Native successful compaction brackets define window IDs: `<session-id>:initial`, then `<session-id>:<compaction-start-seq>`. Own History item IDs are short, window-local decimal integers allocated in original message order within each window. They are reconstructed from the first occurrence of each message identity in the durable log. Assistant items consume numbers but have no inline marker, so visible IDs may have gaps. Tool replacements retain the original number. Ordinary input and final tool results carry a dedicated trailing `[id: N]` text block before their first model consumption. Failed/unclosed brackets do not create windows; other compaction providers' successful brackets do. Session replay reproduces the same references.

History preserves original provenance, full tool arguments and persisted result payloads, including metadata. `nano-human` is human input; `nano-system` remains system material; Inbox results remain tool results with their nested provenance. Failed assistant attempts are excluded. Reads reject active items and cross-session references.

List/search accept `window_id`, `role`, `tool_name`, `recent_first` (true), `limit` (20, maximum 100), and a directional `cursor`. Item snippets use `max_chars_per_item` (1000, maximum 4000). `read` requires `window_id` and `item_id`, with `offset_chars` (0) and `limit_chars` (12000, maximum 20000), returning `total_chars`, `next_offset_chars`, and `truncated`.

Hosts can query an authorized immutable event snapshot through the package root export:

```ts
import { createHistoryView } from 'dsh-agent-context'

const view = createHistoryView(sessionId, authorizedEvents)
view.listWindows({ limit: 20 })
view.search({ role: 'user', query: 'literal text' }) // omit query to list items
view.read(windowId, itemId, 0, 12000)
```

The view includes supplied active and archived records and shares normalization, filtering,
window identity, directional cursors and Unicode slicing with ordinary History. It retains
original event sequence IDs, `time`, role, source and tool metadata. Input mutation, subsequent
session appends and mutation of query results do not change the view. Ordinary History still
excludes active records and rejects reads of them.

The host must authorize and redact records **before** constructing the view, preserving original
sequence numbers and successful compaction start/summary/end brackets for native window IDs.
Filtering and redaction therefore precede counts, search and pagination. The host owns current
authorization, session binding and cursor scope; cursors may only be reused for the same source,
snapshot, query and direction. This API neither discovers sources nor grants access to them.

Short IDs are local to a context window: each new successful window starts at 1, and the same number can occur in different windows. Save the original window ID together with its item ID. Already-issued IDs survive native pruning and restart without a separate index file. Old session-wide short references are not migrated; existing logs and Notes are preserved, but old references may require rediscovery with list/search. History merges physical replacements and returns original content without the plugin's marker; annotation alone does not archive an active item. The host `createHistoryView` API deliberately retains event-sequence item IDs for existing source-evidence consumers. Old Notes using event-sequence own-History IDs are not automatically migrated; use list/search to discover the current IDs. Logs and Notes are preserved.

Tool annotations use native result replacements with adjacent shadow pricing, after host pruning and finalization. No custom persistence event or per-step runtime-context reference snapshot is added. Recovery records are evidence, never new authorization. Existing approvals and delivery revalidation remain the host's responsibility.

Hosts that parse effective message content as structured JSON can use the public `stripContextItemId(content)` helper before parsing. It removes only the plugin-owned trailing marker block and preserves literal marker-looking text.
