# Aviance Spotter

A small Chrome extension for the owner's own laptop. No AI is involved.

## What it does

1. **Spots Facebook posts asking for clients.** About every 30 minutes (the hub decides how often; never more often than every 20 minutes) it opens your Facebook groups feed in a small window, scrolls down, presses "See more" on long posts, reads the posts, and closes the window. It then opens a couple of single groups the same way, with a 20 to 40 second pause between pages. Posts that look like someone asking for clients are sent to the hub, where you see them with a suggested reply. You write and post any reply yourself.
2. **Shows hub alerts on this laptop**, even when the hub tab is closed. Click one and the hub opens on the right screen. When the hub is already open in a tab, the hub shows the alert itself and this extension stays quiet.

## What it never does

- It never types, posts, comments, likes, reacts, messages, joins, follows or fills in a form on Facebook. The only thing it presses is "See more" inside a post. `scan.js` is the whole of what runs on Facebook and it is short enough to read.
- It does nothing on Facebook pages you open yourself. It only reads the window it opened.
- It does not read your Facebook password, cookies, messages or anything outside the groups feed.
- It keeps no password. Signing in keeps a session token on this laptop only, the same as the hub does.
- It talks to exactly three places: facebook.com (to read), the hub's database (to report and to fetch alerts), and aviance.store (to open the hub when you click an alert).

## Install (once)

1. Open Chrome and go to `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder (`extension/aviance-spotter`).
4. Click the Aviance Spotter icon in the toolbar (pin it from the puzzle-piece menu if you do not see it).
5. Sign in with your hub email and password.

Stay signed in to Facebook in the same Chrome. Scanning runs whenever Chrome is open.

## Day to day

- **Turning scanning on or off, how often it runs, and the reply wording** are all set in the hub, not here.
- The icon's window shows who is signed in, whether scanning is on, when the last scan ran and what it found, when the next one is due, and a **Scan now** button.
- A small Facebook window appears in the top-left corner for about half a minute per page during a scan. Leave it alone; it closes itself. If it is fully covered or minimised Facebook may stop loading the feed, and the scan note will say so.
- If you see "Aviance Spotter is signed out", click the icon and sign in again.

## After an update

Go to `chrome://extensions` and press the reload arrow on the Aviance Spotter card.

## Files

- `manifest.json` permissions: alarms, storage, notifications, and the three sites above. Nothing else.
- `background.js` timing, sign-in, reporting to the hub, alerts.
- `scan.js` the reader that runs in the Facebook window the extension opened.
- `spotter-brain.js` the rules that decide whether a post is asking for clients (generated; do not edit by hand).
- `popup.html`, `popup.js`, `popup.css` the icon's window.

## Reading in the background

Chrome tells a page when its tab is in the background, and Facebook then stops
loading the feed. Measured on the live site: six scrolls while the page believed
it was hidden added no posts at all; the same six scrolls believing it was
visible took the feed from 6 posts to 20.

So `awake.js` keeps the one page the add-on opens believing it is on screen.
It runs only on a page whose address carries the add-on's own marker, so every
Facebook page you open yourself is untouched. It reads nothing and sends
nothing. The report to the hub still carries the tab's real state, so if this
ever stops working the hub's last-scan line says "feed did not load".

That is what lets scans run in a background tab without a window ever coming in
front of what you are doing.

## How much it reads

Each scan reads the combined groups feed (about 30 posts), then opens the 8
groups read longest ago and reads at least 15 posts down each one. With about
40 groups and a scan every half hour, every group is opened several times a
day. The hub's Outreach, Facebook, Groups tab lists every group with when it
was last read and how many posts that reading gave, so nothing has to be taken
on trust.

A hidden tab cannot load the next batch of a feed by itself: Chrome stops the
two signals the feed waits for (animation frames, and the observer that says
the bottom of the list has come into view). `awake.js` stands in for both, on
the add-on's own page only. Measured in a tab that really was hidden: without
it the feed stopped at 8 posts for 20 seconds of scrolling; with it the list
went on growing (98 cards to 143 in the same time).
