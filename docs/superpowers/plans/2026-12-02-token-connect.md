# Token Connect Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the approved TUI-only `/token-connect` wizard to T, with masked credentials, verified HTTPS, private atomic configuration and native automatic reload.

**Architecture:** Separate read-only target verification, private configuration persistence, secret input/UI and command orchestration. Reuse existing transport/protocol/identity partitioning; after commit use `await ctx.reload(); return;`, letting the existing single uploader own registration/sync. P production code and all accounting remain unchanged.

**Tech Stack:** Existing TypeScript/Node >=22.19.0, node:test, Pi/TUI host APIs, Windows built-in PowerShell ACL support; no new third-party runtime dependency.

**Spec:** `docs/superpowers/specs/2026-12-02-token-connect-design.md` (user approved2026-12-02).

## Global Constraints

- Only independent T registers `/token-connect`; P remains query-only and receives no uploader or SQLite.
- Two required inputs: server address and masked key. No wizard-written key arguments/history/session entries, plaintext fallback, logging or model calls. A key manually pasted into slash-command arguments may already be in host history before rejection; never promise to erase that history.
- Bare authority -> `https://<authority>/pi-token-usage`; explicit HTTPS URL keeps its path. IPv6 literals require brackets. No HTTP downgrade, redirect following, userinfo, query or fragment.
- Verify with a5-second total deadline before saving; wrong key/TLS/timeout/cancel/serverId mismatch does not alter old configuration or device state.
- Save only T's configuration: POSIX0600 and state-directory0700; Windows allow only current user/SYSTEM/Administrators, protected before writing secret bytes. Fail closed on permission errors.
- Same URL preserves deviceId/activationAt/pending; changing URL needs confirmation and keeps the old partition. Never open/reset SQLite in setup code.
- Use native reload, not a second uploader. Identity verification is not proof of completed background registration/sync; messages must distinguish them. Save/reload failures do not fabricate success or clear state.
- Work directly in `/home/qser3ne-cr/application/pi-extensions/pi-token-usage` on existing main. No automatic branches/worktrees, commits, pushes, installed-package/global-config changes or production-server tests.
- All external task logs/staging under `C:/Users/Vexor/Documents/Tmp/token-connect-command-task`. No manually created task artifacts in C:/VMs. Source Git docs are in the existing T workspace.
- Use fixture keys/isolated agent directories. Real120-server/Windows/creator credentials and ledger are not test fixtures.

## Review Focus

1. A dialog/network result returns after session shutdown or cancellation: do not save late or publish stale success; preserve input/queue and explicitly distinguish an already-crossed commit point.
2. Another process/editor changes configuration while the wizard is open: reject a stale snapshot, and serialize cooperating writers; do not silently overwrite a new target/key.
3. Windows already has explicit broad ACL grants: replacing only inherited grants is insufficient; replace/verify the entire protected DACL before any secret write.
4. Bracketed paste split across chunks, invalid control sequences, oversized input and narrow terminal rendering must never reveal even part of a key or grow an unbounded paste buffer.
5. Configuration was saved but native reload fails or background registration has not finished: retain durable configuration/state and report that exact stage, not “registered/uploaded”.

---

## File Map

- Create `src/remote/connect.ts`: address resolution and read-only identity/pin verification.
- Create `src/remote/config-file.ts`: snapshot reading, guarded private atomic remote-field save, POSIX/Windows protections.
- Create `src/secret-input.ts`: bounded masked secret component, keyboard/paste handling and disposal.
- Create `src/connect-ui.ts`: address dialog, secret modal and cancellable validation loader; never session content.
- Create `src/connect-command.ts`: command guards, confirmation, sequencing, safe notices and terminal native reload.
- Modify `src/index.ts`: register the third command after the two existing commands; cancel active setup on existing session_shutdown hook.
- Create `test/connect-target.test.ts`, `test/connect-config.test.ts`, `test/secret-input.test.ts`, `test/connect-ui.test.ts`, `test/connect-command.test.ts`, `test/connect-host.test.ts`.
- Modify `test/extension.test.ts`, `test/bundled-loader.test.ts` command-list expectations; preserve all existing query/lifecycle assertions.
- Modify `README.md`, `docs/remote-client.md`, `docs/verification.md`; package whitelist already includes all src files.

## Task1: Read-only Target Verification

**Files:** `src/remote/connect.ts`, `test/connect-target.test.ts`.

**Interfaces:**
- `resolveConnectAddress(input:string):string` returns canonical HTTPS base URL or safe RemoteUsageError.
- `verifyConnectTarget(agentDir:string, remote:RemoteSettings, options?:{signal?:AbortSignal;fetchImpl?:typeof fetch}):Promise<ServerIdentity>` reads the existing four-field credential-free pin and calls existing `createTransport(remote).identity()` under one5-second deadline.
- Existing config parser/protocol/transport remain authoritative. No query-worker request, registration, SQLite import or config write in this unit.

- [ ] Write tests asserting `192.0.2.10` -> `https://192.0.2.10/pi-token-usage`, `stats.example.invalid:443` canonicalizes default443, `[2001:db8::1]:8443` keeps brackets/port, and explicit `https://stats.example.invalid/custom` keeps `/custom` while explicit HTTPS root does not gain a prefix.
  Named core test (additional cases follow):
  ```ts
  test('bare targets expand once and explicit root remains root', () => {
    assert.equal(resolveConnectAddress('192.0.2.10'), 'https://192.0.2.10/pi-token-usage');
    assert.equal(resolveConnectAddress('https://stats.example.invalid'), 'https://stats.example.invalid');
    assert.throws(() => resolveConnectAddress('http://stats.example.invalid'));
  });
  ```
- [ ] Add tests for controls, malformed/bare path, HTTP, userinfo, empty/nonempty `?`/`#`, wrong auth, redirect, stalled body, user abort, bad pin and same-URL changed serverId. Assert no files created, no/register or/sync and no fixture key/raw response in thrown errors.
- [ ] Run `node --experimental-strip-types --test test/connect-target.test.ts`; verify RED for the absent functions, not an unrelated import failure.
- [ ] Implement the two interfaces using the existing normalization/schema rules; direct pin parsing stays local rather than refactoring vendored query modules.
- [ ] Rerun targeted tests then `npm test` and `npm run typecheck`; record GREEN and source diff, do not commit.

## Task2: Private Atomic Configuration

**Files:** `src/remote/config-file.ts`, `test/connect-config.test.ts`.

**Interfaces:**
- `ConfigSnapshot = {raw?:string;settings:UsageSettings}`.
- `readConnectConfig(agentDir:string):Promise<ConfigSnapshot>` preserves original raw bytes for comparison; malformed existing data is a safe error, never echoed/repaired silently.
- `saveConnectConfig(agentDir:string, remote:RemoteSettings, expected:ConfigSnapshot, options?:{signal?:AbortSignal;platform?:NodeJS.Platform;run?:AclRunner;rename?:typeof fsPromises.rename}):Promise<void>` resolves only after the protected atomic rename commit. No abort check may retroactively report cancellation after commit.
- `type AclRunner = (executable:string,args:readonly string[],options:{env:NodeJS.ProcessEnv;signal?:AbortSignal})=>Promise<{stdout:string}>`; no shell interpolation or secrets in argv/environment.

- [ ] Write real-temp-file tests: existing remote-only config safely replaced, unrelated Pi settings untouched, expected snapshot enforced, config symlink refused, short exclusive setup lock serializes writers and is removed in finally; existing unknown lock is busy, never force-deleted.
  Named native POSIX test (skip on win32):
  ```ts
  test('POSIX commit protects secret and state parents', {skip:process.platform==='win32'}, async t => {
    const root = await temporary(t), snapshot = await readConnectConfig(root);
    await saveConnectConfig(root, {url:'https://stats.example.invalid',token:'fixture-key'}, snapshot);
    assert.equal((await stat(join(root,'pi-token-usage.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(root,'pi-token-usage','remote-v1'))).mode & 0o777, 0o700);
  });
  ```
- [ ] Add failure tests for permission helper, write/rename, changed source snapshot and abort before commit; original bytes stay exact and no secret temp remains. Successful POSIX file0600/state-parent0700 and existing same-URL device DB/pin bytes remain unchanged.
- [ ] Add Windows branch tests proving full protected DACL replacement, not just inherited-grant removal; file is empty before ACL succeeds and no key reaches child arguments/output. Add a native Windows-only test in a new temp agent directory verifying actual ACL principals via PowerShell, including removal of a deliberately broad explicit grant on the fixture.
- [ ] Run targeted tests and observe RED. Implement protected temp-open -> permission -> write/sync -> final snapshot check -> rename. Guard cooperating writers using a short exclusive lock; cleanup on errors, retain unknown/crashed locks for explicit recovery rather than unsafe stale removal.
- [ ] Use built-in PowerShell with fixed encoded script and path-only child environment to create/verify a fresh FileSecurity/DirectorySecurity DACL for current SID/SYSTEM/Administrators. POSIX uses ownership checks and chmod. Never reset a directory to broad inherited ACLs as an intermediate step.
- [ ] Rerun targeted tests, whole `npm test`/typecheck; record GREEN. Native Windows verification will also run from a Tmp staging copy during Task5, without touching real client config.

## Task3: Masked Input and Wizard UI

**Files:** `src/secret-input.ts`, `src/connect-ui.ts`, `test/secret-input.test.ts`, `test/connect-ui.test.ts`.

**Interfaces:**
- `SecretInput` implements Pi TUI Component/Focusable with `constructor(options:{onSubmit:(value:string)=>void;onCancel:()=>void;requestRender:()=>void})`, `focused:boolean`, `handleInput(data:string):void`, `render(width:number):string[]`, `invalidate():void`, `clear():void` and `dispose():void`. Its only submitted value is the in-memory key; render output contains only masking and fixed UI text.
- `promptConnectAddress(ctx,previousUrl?):Promise<string|undefined>`, `promptConnectSecret(ctx,resolvedUrl,signal?):Promise<string|undefined>`.
- `runConnectProbe(ctx,work:(signal:AbortSignal)=>Promise<ServerIdentity>,signal?):Promise<ServerIdentity|undefined>` uses a cancellable BorderedLoader; undefined means user cancellation, not successful auth.

- [ ] Test fixture key typing/paste/Enter, backspace and Ctrl-U, Escape, supported terminal key encodings, empty/oversized/control input, split bracketed-paste delimiters and unterminated overflow. Every frame, including width1/resize/focus/theme/dispose, must omit both whole key and meaningful raw fragments.
  Named masking test:
  ```ts
  test('secret render never contains typed plaintext', () => {
    const input = new SecretInput({onSubmit:()=>{},onCancel:()=>{},requestRender:()=>{}});
    input.handleInput('FIXTURE-KEY-123');
    for (const width of [1,8,80]) assert.doesNotMatch(input.render(width).join('\n'), /FIXTURE|KEY|123/);
    input.dispose();
  });
  ```
- [ ] Test the real component and modal factories with fake terminal/theme scheduling: resolved target appears before secret submission, program status is auth, cancel/dispose clears model state, aborted loader cannot call done twice or produce late success. No appendEntry/sendUserMessage/model API/editor-history writes are permitted.
- [ ] Run targeted tests to RED, implement bounded4096-character single-line input. Paste buffering must also be bounded. Keep help explicit (paste/backspace/Ctrl-U/Enter/Esc); do not advertise unsupported editor behavior.
- [ ] Use native width/cursor helpers and fresh component instances; never render a native plaintext Input containing the key and then mask its returned screen text.
- [ ] Rerun targeted and full tests/typecheck; record GREEN, no commit.

## Task4: Command, Lifecycle and Native Reload

**Files:** `src/connect-command.ts`, `src/index.ts`, `test/connect-command.test.ts`, `test/extension.test.ts`, `test/bundled-loader.test.ts`.

**Interfaces:**
- `registerConnectCommand(pi:ExtensionAPI):{cancelActive():void}` registers exactly one `token-connect` command and guards one active wizard per extension instance. Narrow dependency injection can substitute Task1/2/3 primitives in orchestration tests; separate tests exercise the real primitives.
- `cancelActive()` aborts only the current setup on session_shutdown; it must not permanently disable commands if the same instance sees a later session_start.
- Keep command order `token`, `token-usage`, `token-connect`. Existing two query signatures/renderers stay unchanged.

- [ ] Write tests for non-TUI (RPC notification, print fixed stderr without invoking UI), nonempty args, busy/unsupported reload context, cancelled address/key/confirmation, duplicate invocation, changed URL confirmation, auth/storage failure and shutdown during each awaited stage. No raw args/keys in notices/entries and no preflight registration or second uploader.
  Named noninteractive test, using only the command's real public guard:
  ```ts
  test('rpc never prompts for or echoes a key', async () => {
    const commands = new Map(), notices:string[] = [];
    registerConnectCommand({registerCommand:(name:any,command:any)=>commands.set(name,command)} as ExtensionAPI);
    await commands.get('token-connect').handler('DO_NOT_ECHO_KEY', {
      mode:'rpc',hasUI:true,ui:{notify:(text:string)=>notices.push(text)}
    } as unknown as ExtensionCommandContext);
    assert.doesNotMatch(notices.join('\n'), /DO_NOT_ECHO_KEY/);
  });
  ```
- [ ] Add same-URL state fixture with existing deviceId/activationAt/pending and assert setup never changes those bytes. New-URL confirmation cancellation must preserve old partition/config; acceptance writes only new configuration and never forwards the old queue.
- [ ] Add positive ordering test: resolve -> masked key -> target-change confirmation if needed -> validate -> guarded save -> exact approved notice `认证验证通过，配置已保存，将重载启用` -> native `ctx.reload()` exactly once. Assert cancellation/shutdown before commit blocks late writes/reload; save-success/reload-failure says configuration is saved and asks manual `/reload` without resetting state. No active setup cleanup may depend on post-reload old state.
- [ ] Run focused tests to RED; implement handler, safe platform-name default/retained old deviceName, shared shutdown cancellation and direct terminal native reload. Capability-check required APIs before collecting secrets; keep existing Pi1.5 dev-dependency tests compatible without bumping dependency versions.
- [ ] Update only the legitimate third-command expectations in existing T tests, then run full T suite/typecheck. Confirm local mode remains network/SQLite inert and existing global query fences/lifecycle tests pass.

## Task5: Actual-host, Cross-platform and Delivery Gate

**Files:** `test/connect-host.test.ts`, `test/bundled-loader.test.ts`, `README.md`, `docs/remote-client.md`, `docs/verification.md`, approved spec/plan.

- [ ] Add an actual Pi1.7 bundle/SDK test in an isolated temp agent directory using `createAgentSession`, in-memory settings/session/auth and explicit T-only resource loading; no personal packages/provider credentials or LLM transport calls. `session.prompt('/token-connect')` dispatches the command; attach controlled UI via `session.bindExtensions()`.
- [ ] Name the actual-host test `Pi1.7 token-connect reloads natively without model calls or key in transcript`. Configure the isolated SDK fixture above with `modelRequests:unknown[]` collecting any forbidden model calls and a `FIXTURE_KEY`; after `await session.prompt('/token-connect')`, assert `assert.equal(modelRequests.length,0)` and `assert.equal(JSON.stringify(session.messages).includes(FIXTURE_KEY),false)`.
- [ ] Supply fixture UI input and an injected HTTPS identity response, use the real host command context's reload path, and assert shutdown -> resources reload -> session_start, one uploader after reload, no extra slash command/report/model message containing the key, stable existing binding or one new fixture registration. Existing `discoverAndLoadExtensions` production-only test must include the third command and remain inert without remote.
- [ ] Run `npm test`, `npm run typecheck`, `npm pack --dry-run --json`, `git diff --check`. Run actual host with `PI_HOST_BUNDLE=/home/qser3ne-cr/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js`. Every test failure must be resolved or explicitly block completion; no “targeted tests only” success claim.
- [ ] Stage only needed new filesystem module/test dependencies under the Windows Tmp task directory and run native Windows config/ACL tests with fixture keys. Do not import/overwrite installed sources or real agent configuration. Mark any unperformed manual Windows/Linux TUI verification as unperformed; render/SDK tests are not manual acceptance.
- [ ] Run P `npm test`/typecheck and actual Pi1.7 integration/loader regression read-only, verifying no P production changes, duplicate uploader/commands or footer regression. The current P tests filter only fast commands and should not require a source edit for T's extra command; stop and explain if an unexpected coupling is found.
- [ ] Document `/token-connect`, address expansion/custom prefix, masked-key warning, TUI/capability requirements, Windows permissions, cancellation, URL switch/identity preservation, auto reload and distinction between verified/saved/background synced. No real IP/key in source docs.
- [ ] Review entire tracked+untracked diff, package contents, source/index/installation/server boundaries and secret search with fixture sentinels. Record RED/GREEN/full-suite/native-host/native-Windows logs and limitations under the task directory. No automatic commit/push/package update/deployment.

## Plan Self-review

- Spec coverage: Tasks1/2 cover HTTPS/pin/security/state; Task3 covers secret UI; Task4 covers identity/target confirmation/lifecycle/reload; Task5 covers existing T/P behavior, real host/platforms and documentation.
- Step scan: named code assertions pin each deliverable; red/green is the focused test file(s) under the package's node strip-types test invocation, followed by full-suite/typecheck gates. Default commit steps are replaced by durable gate logs because publication is not authorized.
- Type consistency: all later tasks consume the named interfaces above; RemoteSettings/UsageSettings/ServerIdentity were checked against actual existing exports. No uploader/server API or vendor protocol changes are required.
- Review Focus1/2/3/4/5 pinned respectively to Task4 cancellation, Task2 concurrency, Task2 native Windows ACL, Task3 fragmented paste and Task4/5 saved-vs-reloaded behavior.
- No user-authorized release is inferred. Each task records its own gate instead of the skill's default commit step; commit/push remains a separate explicit request.

Execution recommendation: native implementation in this session because these five tasks share a small set of tightly coupled security/lifecycle interfaces, followed by one read-only independent whole-change review if the user authorizes that method. Do not dispatch agents before that choice.
