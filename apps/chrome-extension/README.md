# GoatCitadel for Chrome on Windows

Share readable text from the current Chrome tab, including a signed-in page, as a plain-text attachment to a GoatCitadel Chat draft.

## Set up the preview release

1. Install a Windows GoatCitadel build containing the Chrome share host. The installer registers the native host for your Windows account.
2. Extract the extension ZIP. In Chrome, open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Select the extracted folder that directly contains `manifest.json`. Windows Explorer may show it as `manifest` with type **JSON File** when extensions are hidden.
3. Pin GoatCitadel in the Chrome toolbar. Open a regular webpage and optionally select the passage you want to share.
4. Click **Share with GoatCitadel**, review the text and source, and choose **Open Chat draft**.
5. Choose a workspace and conversation in GoatCitadel, then select **Attach to draft**. The attachment appears in the composer. Review it and send when ready.

The Chrome preview shows the complete attachment that will be transferred. Query strings and fragments are omitted from its source URL. Form fields, editable text, hidden text, and embedded frames are excluded. Chrome keeps its existing login. Before you attach, the Windows app holds the handoff in memory for up to five minutes. Restarting the app clears pending shares.

## Read a tab for Browser Errands

With Browser Errands enabled, choose **Hand off to Browser Errands** in Chrome. In the installed Windows app, choose the Chat destination and select **Read this tab** within one minute. This reads the selected document once and attaches its visible text to the unsent draft. Closing or replacing the Chrome document requires a fresh handoff. The extension keeps the login in Chrome. This handoff has no click, typing, or navigation commands.

If Chrome reports that the connection is unavailable, check that the Windows build includes `app\desktop\chrome-share-host.json`. From the extension’s popup, retry after starting GoatCitadel. Dismiss a prior pending capture in GoatCitadel before sharing another page.

If Chat reloads during attachment, GoatCitadel shows which draft to check. If the attachment is missing, dismiss the notice and share the page again.

The manifest contains the public key for the unpacked preview identity. Chrome Web Store publication requires coordinating the Store extension ID with the native host allowlist and the desktop host's origin check before distributing either component.
