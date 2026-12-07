# Permissions & single purpose

Text for the Web Store "Privacy practices" tab. Matches `packages/extension/manifest.json`; if the manifest changes, update this page.

## Single purpose

Move pages, databases and whole page trees between Notion and Drime Pages.

## Permission justifications

| Permission | Justification |
| --- | --- |
| `storage` | Saves the user's Drime / Notion tokens, workspace id and options in `chrome.storage.local` so they do not have to be re-entered. Never synced and never sent anywhere except the two services. |
| `activeTab` | When the user opens the popup, reads the URL of the active tab to prefill the source field if it is a Notion or Drime page. Nothing else is read from the tab. |
| `cookies` | Only for the optional, off-by-default, EXPERIMENTAL "use my Drime login" session mode: reads the app.drime.cloud `XSRF-TOKEN` cookie. Testing shows Drime currently rejects cookie-session requests from the extension origin, so this mode does not work yet; consider dropping this permission before store submission. Unused when an API token is configured. |
| `identity` | Notion OAuth sign-in via `chrome.identity.launchWebAuthFlow`. The token exchange runs on a separate server so the client secret never ships in the extension. |
| Host `https://api.notion.com/*` | Notion's official API; the extension's background worker calls it directly (the API has no CORS headers for web pages). |
| Host `https://www.notion.so/*` and `https://*.notion.site/*` | Reads pages the user chooses to migrate, including published pages through Notion's public page API, and detects Notion URLs. |
| Host `https://app.drime.cloud/*` | Drime's API and app; creates and reads the notes, databases and uploads involved in a transfer. |

## Data usage disclosures (dashboard checkboxes)

- Collects user data: **No** (tokens and page content stay on the device and go only to the user's own Notion and Drime accounts).
- Remote code: **No**.
- Data sold to third parties: **No**. Used for unrelated purposes: **No**. Used for creditworthiness / lending: **No**.

Certify the three limited-use statements as required by the dashboard.

## Reviewer notes

To test, a reviewer needs a Drime API token (app.drime.cloud > Settings > Developers). A published Notion page URL works as a source with no Notion token. Use **Dry run** to see counts without writing.
