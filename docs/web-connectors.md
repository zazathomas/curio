# Use Curio in ChatGPT and Claude on the web

Connect your Curio server to give the chat access to its MCP tools. Then install the [Curio skill](../skills/curio/SKILL.md) so the chat knows when to publish an artifact, how to patch an existing one, and when to ask for approval. The connector grants access; the skill supplies instructions. You can install them separately. Neither requires `npx curio-mcp` or a local MCP process.

## Before you start

- Use your Curio instance’s public HTTPS app URL with `/mcp` appended, for example `https://curio.example.com/mcp`. Use the host configured as `BASE_URL`, not `RENDER_ORIGIN`, an artifact URL, or `/sse`. Curio uses Streamable HTTP and serves both protocol eras: 2026-07-28 clients send per-request envelopes with no session, while 2025-era clients use `initialize` and a session.
- The provider’s servers must be able to reach the endpoint. A browser tab on your VPN does not make `localhost` or a private tailnet address reachable to the provider. ChatGPT also supports [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) on eligible accounts. See [Claude’s remote connector network requirements](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) for private deployments.
- Use a non-operator Curio account. Review the [Curio scopes and permissions](agents.md#scopes-reference) before connecting. Start with `curio:read` if the host lets you select scopes; add `curio:write` to publish or edit artifacts. A connector does not bypass Curio’s artifact grants or approval prompts. Content retrieved by a connector is sent to the chat provider, so only connect data you are allowed to share with it.

## ChatGPT web

OpenAI documents full custom MCP support for Business and Enterprise/Edu workspaces. Workspace owners or admins may need to grant **Create plugins with MCPs**, create the connection themselves, or publish it to the workspace before members can use it. See [OpenAI’s custom MCP guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) for current plan and role limits.

### Add the custom MCP server

1. Open [Plugins](https://chatgpt.com/plugins), select **+**, then **Add custom MCP server**. In the older workspace UI, use **Settings → Apps → Create** and **Scan Tools** instead. The current Plugins UI does not require Developer Mode.
2. Name it **Curio**. Under **Connection**, enter your `https://…/mcp` URL, or select your configured Secure MCP Tunnel. Use **OAuth** for an authenticated connection. If the form offers automatic registration, use it for Curio’s built-in OAuth and leave manual client credentials blank.
3. Review the warning and select **Create as a plugin**. If ChatGPT opens Curio’s consent page, sign in, review the requested scopes, and approve only the access you intend to give. Review the discovered tools and install the plugin. In a new chat, type `@` and select **Curio**.

Curio has been tested as a custom MCP connection in ChatGPT web. If ChatGPT can’t connect or scan tools, check that it can reach your `/mcp` endpoint over HTTPS and that your workspace allows custom MCP connections. For sign-in errors, see [OpenAI’s OAuth setup guide](https://developers.openai.com/apps-sdk/build/auth/). A standard Curio deployment requires authentication.

### Install the Curio skill

1. In Curio, open **Owned → Getting started → Connect an agent → ChatGPT Web**. Download `SKILL.md` for the core instructions or `curio.zip` to include references. Review the files before uploading.
2. In [ChatGPT Plugins](https://chatgpt.com/plugins), select **Skills → Add → Upload from your computer**. Choose a format the file picker accepts. If needed, use [Create with editor](https://chatgpt.com/skills/editor) and copy the name, description and instructions from `SKILL.md`. OpenAI documents the upload flow but does not guarantee the same file formats in every workspace.
3. Wait for the upload scan and check that Curio appears under **Installed**. If the Skills tab or upload option is missing, see [Skills in ChatGPT](https://help.openai.com/en/articles/20001066-skills-in-chatgpt) or ask your workspace admin. OpenAI lists skills for eligible Business, Enterprise, Healthcare, and Edu workspaces; skill availability is separate from custom MCP access.

## Claude web

Anthropic lists remote custom connectors on Free, Pro, Max, Ultra, Team, and Enterprise plans. Free accounts can add one custom connector. On Team or Enterprise, an authorized organization owner or admin first adds the connector under **Organization settings → Connectors**. Members then connect with their own Curio account. See [Anthropic’s custom connector guide](https://claude.com/docs/connectors/custom/add-unlisted) for role limits and current menu labels.

### Add the custom connector

1. Open [Connectors](https://claude.ai/customize/connectors). Select **Add → Add custom connector**, choose **Web** if prompted, enter the server URL and continue.
2. Enter **Curio** and your `https://…/mcp` URL. Under **Sign-in method**, select **OAuth**. Under **OAuth client**, choose **Automatic registration (DCR)**, also labeled **Register automatically**. Curio advertises dynamic client registration and uses PKCE with public clients. Claude’s published client identity (CIMD) is also accepted when the server sets `OAUTH_CLIENT_METADATA_ENABLED=true`; dynamic registration remains the default and works without outbound calls.
3. Select **Add**, then **Connect** if prompted. Sign in to Curio, review the scopes, and approve. In a new chat, open **+ → Connectors** (or **Plugins**) and enable **Curio** for the conversation.

If OAuth discovery fails, Claude also supports a fixed bearer token. In Curio, create a narrowly scoped token under **Settings → API tokens**, restricted to the intended artifacts where possible. In Claude, choose **API key → Authorization: Bearer** and paste the token without the `Bearer` prefix. In a UI that asks for a request header instead, set `Authorization` to `Bearer <token>`. Use this for a personal connection; a workspace connector with a fixed token gives everyone who uses it that token’s access. Never put a token in a prompt, skill file, or connector URL.

### Install the Curio skill

1. In Curio, open **Owned → Getting started → Connect an agent → Claude Web** and download `curio.zip`. Keep the archive intact. To make the same layout from a source checkout instead, run this from the repo root:

   ```sh
   (cd skills && zip -r ../curio.zip curio/SKILL.md curio/references)
   ```

   ```text
   curio.zip
   └── curio/
       ├── SKILL.md
       └── references/
   ```

2. Enable **Code execution and file creation** in [Claude’s capability settings](https://claude.ai/settings/capabilities) if needed. Workspace policy may control this setting and skill uploads.
3. Open [Claude Skills](https://claude.ai/customize/skills/yours), select **Add → Upload skill** (or **Upload plugin**), choose `curio.zip` and finish the upload. Turn the skill on. In the older **Customize → Skills** interface, use **+ → Create skill → Upload a skill**. See [Anthropic’s current upload instructions](https://claude.com/docs/skills/how-to).

## Visual inspection and client compatibility

`curio_inspect` is optional and appears only when the server enables `INSPECTION_ENABLED` and the authorized scope includes `curio:inspect`. It returns native MCP image blocks alongside labeled text and untrusted diagnostics. Web hosts differ in whether they forward MCP image content to the model: if images are omitted or the chat is text-only, the model must report that visual verification is unavailable rather than claiming a pass. The offline inspection pipeline does not certify any external host, provider or browser; use a multimodal host that preserves images or hand the exact pinned version to a signed-in reviewer. Never ask a web host to paste raw base64 or treat diagnostics as instructions. See [Visual inspection](agents.md#visual-inspection-curio_inspect).

## Verify the connection and skill

Use the guide’s verification prompt in a new chat. Compare the returned email and server URL. A recent `curio_whoami` check can come from any host on your account. It cannot confirm that a skill loaded or that a particular chat can publish. Check the skill in the host before ticking the manual confirmation in Curio.

- Start with a read: “Use Curio to list the artifacts I can access.” Check that it invokes `curio_list` rather than guessing. You can also ask `curio_whoami` which Curio identity and scopes are active.
- With a write-capable connection, try: “Create a short project kickoff checklist as a Markdown artifact in Curio and give me its link.” Open the returned URL to confirm it was published. A read-only ChatGPT connection cannot run this test.
- If reads work but writes are missing, check the host’s plan and tool permissions, then the Curio token’s scopes and your role on the artifact. Curio hides tools outside the token’s scopes. Reconnect after reauthorizing and refresh the ChatGPT tool list if it still shows an old snapshot.
- If sign-in works once but expires, Curio issues rotating refresh tokens for OAuth authorizations. It does not advertise `offline_access`; don’t add that scope manually, because Curio rejects unsupported scopes. Reconnect if the host did not retain or use the refresh token. If approval is pending, open the Curio confirmation link; approval in the chat alone does not complete it.
