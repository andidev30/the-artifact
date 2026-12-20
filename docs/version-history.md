# Version history

Every publish to the same link adds a new version. Nothing is overwritten.

## Browsing versions

Open a page and choose **History** (editors and owners). Each version shows when it was published, by whom and with which agent. When the agent's app sent a link to the conversation that made the version, **Open the conversation** opens it in a new tab (see [Links to the conversation](/docs/publishing#links-to-the-conversation)). Pick one to see it in place; a strip at the top says which version you are viewing, with a way back to the latest.

## Comparing two versions

In **History**, tick **Compare** on two versions and choose **Compare**. The page opens both, with a choice of how to look at them:

- **Side by side** shows the two versions next to each other, each running as it would at the link. On a phone they are stacked.
- **Changes** lists the files that were added, removed or changed, with their sizes, and the lines that changed in each text file. Added lines are marked **+** and removed lines **−**, with a few unchanged lines around them for context.

Change either version with **From** and **To** at the top. Images, fonts and other files that aren't text show as changed without a line diff, and so do text files bigger than 200 KB or with more than 2,000 changed lines.

## Live updates

A page that is open shows a new version as soon as it is published, without a reload: the frame loads it and the bar says **Updated to version N** for a few seconds. Where focus was, it stays. This is how `the-artifact publish --watch` works for everyone who has the page open (see [Watching a folder](/docs/publishing#watching-a-folder)).

The page checks every few seconds while its tab is visible, less and less often while it's hidden, and at once when you come back to it. Someone looking at an older version from **History** keeps seeing it; going back to the latest picks up whatever was published meanwhile. If the page is deleted or no longer shared with you, it stops checking.

## Restoring

**Restore this version** publishes that version's HTML and files again as a new version. The history keeps both, so you can always go back.

To keep a copy, choose **Download** in the **…** menu while viewing a version: you get a zip of its `index.html` and files.

## From your agent

Agents see the same history with `list_versions`, compare two versions with `diff_versions`, restore with `restore_version` and download a version with `download_artifact`, with the same rules as the app (see [Publishing](/docs/publishing#list_versions)). Ask in plain words, for example "what changed since yesterday?" or "go back to the version from this morning".

## How long versions are kept

On your own server, for as long as the page exists, unless the organization has a [retention policy](/docs/retention) (an Enterprise feature). On the hosted service's free Personal plan, a personal page keeps the versions from the last 7 days; older ones are deleted once a day. The current version is always kept, however old it is. Pages in an organization keep their full history.

## Views of each version

**Views** next to **History** shows how many times each version was opened and who opened it. See [Who opened a page](/docs/sharing#who-opened-a-page).

## Who can see history

Only people who can edit the page. Older versions can contain things the author removed on purpose, so viewers and people with the link only see the current version.
