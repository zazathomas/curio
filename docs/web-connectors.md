# Use Curio in ChatGPT and Claude on the web

Connect your Curio server to give the chat access to its MCP tools. Then install the [Curio skill](../skills/curio/SKILL.md) so the chat knows when to publish an artifact, how to patch an existing one, and when to ask for approval. The connector grants access; the skill supplies instructions. You can install them separately. Neither requires `npx curio-mcp` or a local MCP process.

## Before you start

- Use your Curio instance’s public HTTPS app URL with `/mcp` appended, for example `https://curio.example.com/mcp`. Use the host configured as `BASE_URL`, not `RENDER_ORIGIN`, an artifact URL, or `/sse`. Curio uses Streamable HTTP.
- The provider’s servers must be able to reach the endpoint. A browser tab on your VPN does not make `localhost` or a private tailnet address reachable to the provider. ChatGPT also supports [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) on eligible accounts. See [Claude’s remote connector network requirements](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) for private deployments.
- Use a non-operator Curio account. Review the [Curio scopes and permissions](agents.md#1-scopes-reference) before connecting. Start with `curio:read` if the host lets you select scopes; add `curio:write` to publish or edit artifacts. A connector does not bypass Curio’s artifact grants or approval prompts. Content retrieved by a connector is sent to the chat provider, so only connect data you are allowed to share with it.

## ChatGPT web

OpenAI documents full custom MCP support for Business and Enterprise/Edu workspaces. Pro supports read/fetch access only. Workspace owners or admins may need to grant **Create plugins with MCPs**, create the connection themselves, or publish it to the workspace before members can use it. See [OpenAI’s custom MCP guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) for current plan and role limits.

### Add the custom MCP server

1. Open [Plugins](https://chatgpt.com/plugins), select **+**, then **Add custom MCP server**. In the older workspace UI, use **Settings → Apps → Create** and **Scan Tools** instead. The current Plugins UI does not require Developer Mode.
2. Name it **Curio**. Under **Connection**, enter your `https://…/mcp` URL, or select your configured Secure MCP Tunnel. Use **OAuth** for an authenticated connection. If the form offers automatic registration, use it for Curio’s built-in OAuth and leave manual client credentials blank.
3. Review the warning and select **Create as a plugin**. If ChatGPT opens Curio’s consent page, sign in, review the requested scopes, and approve only the access you intend to give. Review the discovered tools and install the plugin. In a new chat, type `@` and select **Curio**.

Curio has been tested as a custom MCP connection in ChatGPT web. If ChatGPT can’t connect or scan tools, check that it can reach your `/mcp` endpoint over HTTPS and that your workspace allows custom MCP connections. For sign-in errors, see [OpenAI’s OAuth setup guide](https://developers.openai.com/apps-sdk/build/auth/). A standard Curio deployment requires authentication.

### Install the Curio skill

1. Open [Curio’s `SKILL.md` on GitHub](https://github.com/zazathomas/curio/blob/main/skills/curio/SKILL.md), select **Raw**, and save it as `SKILL.md`.
2. In [ChatGPT Plugins](https://chatgpt.com/plugins), open **Skills → Add → Upload from your computer**. Select the skill file. If your uploader asks for a package, use the `curio.zip` layout below. If you have **Create with editor** instead, create a skill named `curio` and copy the description and instructions from `SKILL.md` into the editor.
3. Wait for the upload scan and check that Curio appears under **Installed**. If the Skills tab or upload option is missing, see [Skills in ChatGPT](https://help.openai.com/en/articles/20001066-skills-in-chatgpt) or ask your workspace admin. OpenAI lists skills for eligible Business, Enterprise, Healthcare, and Edu workspaces; skill availability is separate from custom MCP access.

## Claude web

Anthropic lists remote custom connectors on Free, Pro, Max, Ultra, Team, and Enterprise plans. Free accounts can add one custom connector. On Team or Enterprise, an authorized organization owner or admin first adds the connector under **Organization settings → Connectors**. Members then connect with their own Curio account. See [Anthropic’s custom connector guide](https://claude.com/docs/connectors/custom/add-unlisted) for role limits and current menu labels.

### Add the custom connector

1. Open [Customize → Connectors](https://claude.ai/customize/connectors). Select **+ Add → Custom → Web**, or **+ Add → Add custom connector** if that is what your account shows.
2. Enter **Curio** and your `https://…/mcp` URL. Under **Sign-in method**, select **OAuth**. Under **OAuth client**, choose **Automatic registration (DCR)**, also labeled **Register automatically**. Curio advertises dynamic client registration and uses PKCE with public clients; its built-in OAuth does not support Claude’s published client identity (CIMD).
3. Select **Add**, then **Connect** if prompted. Sign in to Curio, review the scopes, and approve. In a new chat, open **+ → Connectors** (or **Plugins**) and enable **Curio** for the conversation.

If OAuth discovery fails, Claude also supports a fixed bearer token. In Curio, create a narrowly scoped token under **Settings → API tokens**, restricted to the intended artifacts where possible. In Claude, choose **API key → Authorization: Bearer** and paste the token without the `Bearer` prefix. In a UI that asks for a request header instead, set `Authorization` to `Bearer <token>`. Use this for a personal connection; a workspace connector with a fixed token gives everyone who uses it that token’s access. Never put a token in a prompt, skill file, or connector URL.

### Install the Curio skill

1. Make a ZIP containing a single `curio` folder with `SKILL.md` inside it. From a checkout, with a ZIP utility installed, run the following from the repo root. Or download the raw `SKILL.md`, put it in a folder named `curio`, and compress that folder.

   ```sh
   (cd skills && zip ../curio.zip curio/SKILL.md)
   ```

   ```text
   curio.zip
   └── curio/
       └── SKILL.md
   ```

2. Enable **Code execution and file creation** in [Claude’s capability settings](https://claude.ai/settings/capabilities) if needed. Workspace policy may control this setting and skill uploads.
3. Open [Customize → Skills](https://claude.ai/customize/skills), select **+ → Create skill → Upload a skill**, and upload `curio.zip`. Enable the skill if it is not already enabled. See [Use skills in Claude](https://support.claude.com/en/articles/12512180-use-skills-in-claude) and [Anthropic’s packaging guide](https://support.claude.com/en/articles/12512198-how-to-create-custom-skills).

## Verify the connection and skill

- Start with a read: “Use Curio to list the artifacts I can access.” Check that it invokes `curio_list` rather than guessing. You can also ask `curio_whoami` which Curio identity and scopes are active.
- With a write-capable connection, try: “Create a short project kickoff checklist as a Markdown artifact in Curio and give me its link.” Open the returned URL to confirm it was published. A read-only ChatGPT connection cannot run this test.
- If reads work but writes are missing, check the host’s plan and tool permissions, then the Curio token’s scopes and your role on the artifact. Curio hides tools outside the token’s scopes. Reconnect after reauthorizing and refresh the ChatGPT tool list if it still shows an old snapshot.
- If sign-in works once but expires, Curio issues rotating refresh tokens for OAuth authorizations. It does not advertise `offline_access`; don’t add that scope manually, because Curio rejects unsupported scopes. Reconnect if the host did not retain or use the refresh token. If approval is pending, open the Curio confirmation link; approval in the chat alone does not complete it.
