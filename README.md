<div align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="">
  <h1>SoundCloud Jam</h1>
  <p>Listen to SoundCloud with friends, in sync, from a server on your own computer.<br>Like a Spotify Jam, but for SoundCloud.</p>
</div>

![The jam page: the current track on the left, the shared queue on the right](assets/screenshot.png)

<p align="center">
  <img src="assets/home.png" width="62%" alt="The home page, with a button to join the running jam">
  <img src="assets/phone.png" width="22%" alt="The jam on a phone">
</p>

## Features

- **Synced playback.** Everyone hears the same moment on their own device, and late joiners drop in at the right spot.
- **One shared queue.** Anyone can paste SoundCloud track or playlist links, including the short links from the mobile app.
- **Host controls.** The host runs playback from any device, and can let guests control it too.
- **A link is all friends need.** One computer runs the jam. Everyone else opens a web address on a phone or computer, with no account or install.
- **Room for a crowd.** Up to 50 people can be in one jam.
- **No API key.** It uses SoundCloud's own embedded player and public link lookup.

## Quick start

Do this on the one computer that will host. You need [Node.js](https://nodejs.org) 20 or newer.

```sh
git clone https://github.com/npyrz/soundcloud-jam.git
```

You can also use **Code > Download ZIP** on GitHub and extract it.

Then open the folder and double-click **Start-Jam.cmd** (Windows) or **start-jam.command** (macOS). The first start sets everything up. If you prefer a terminal, run `npm install` once and then `npm start`.

1. Your jam opens in the browser. Type your name to go in. You're the host.
2. Within a minute, the invite link appears in the jam. The public address is also shown in the console window.
3. Send either one to as many friends as you like. The address opens a home page with a **Join** button, and the invite link goes straight to your jam.
4. Paste SoundCloud links to fill the queue.

Only the host computer has a console window. Closing it ends the jam.

The first start downloads Cloudflare's `cloudflared` program into `node_modules`. It provides the public address.

### Run it on a computer you're not sitting at

This suits a spare Windows laptop that stays on. It runs with no window, and you host from your own phone or computer. In PowerShell on that machine, in the project folder:

```powershell
powershell -ExecutionPolicy Bypass -File Background.ps1          # start or restart
powershell -ExecutionPolicy Bypass -File Background.ps1 -Stop    # stop
```

It prints two addresses, and keeps them in `address.txt` while the jam runs:

- **Friends** is the one to share.
- **Host (private)** makes whoever opens it the host, from any device. Keep it to yourself.

`npm start` shows both in its console too.

**No Node.js on that machine?** You don't have to install it. This downloads a copy into the project folder, and `Background.ps1` finds it there:

```powershell
curl.exe -fLo node.zip https://nodejs.org/dist/v26.15.1/node-v26.15.1-win-x64.zip
tar.exe -xf node.zip
```

**After the computer restarts,** run `Background.ps1` again and send out the new address.

**To update,** stop the jam, copy the new files over the old ones, delete `node_modules`, and start it again.

### More than one jam

The home page shows the main jam. Anyone can also press **Start a separate jam** to get their own queue and be its host. Separate jams aren't listed, so people need the link or code to find them.

## Who can do what

| Action | Host | Guest | Guest, with **Guests can control playback** on |
| --- | :---: | :---: | :---: |
| Add songs | ✓ | ✓ | ✓ |
| Remove their own songs | ✓ | ✓ | ✓ |
| Play, pause, seek, skip | ✓ | | ✓ |
| Reorder the queue, remove any song | ✓ | | ✓ |
| Turn guest controls on or off | ✓ | | |

In the main jam, the host is anyone using the host computer itself, or anyone who opened the private host link. In a separate jam, it's the person who started it, in the browser they started it from.

## Commands

| Command | What it does |
| --- | --- |
| `npm start` | Runs the server and opens a public address |
| `npm run local` | Runs without a public address |
| `npm test` | Runs the tests |
| `Background.ps1` | Runs with no window on Windows. Add `-Stop` to stop it |

The server uses port 3000, or the next free one if that's taken. To pick one yourself, set `PORT`:

```sh
PORT=4000 npm start               # macOS, Linux, Git Bash
$env:PORT=4000; npm start         # PowerShell
```

## Limits

- **The host computer has to stay awake.** If it sleeps, the jam drops out.
- **Jams aren't saved.** Stopping the server ends the jam, and the public address changes on every start.
- **Anyone with the address can join,** so share it only with people you want there.
- **Some tracks won't play, or are cut to a preview.** SoundCloud's own rules apply, including Go+ and country limits.
- **Playlists** add up to 100 songs at a time. The queue holds 200.
- **Browsers:** tested in desktop Chrome. Sound in Firefox, in Safari and on phones hasn't been confirmed yet.

## Troubleshooting

| Problem | Try this |
| --- | --- |
| No sound after joining | Press **Listen along**, or press play in the SoundCloud player itself |
| "SoundCloud's player was blocked" | Turn off your ad blocker for the page and reload |
| A friend sees "site not found" | Wait a minute and try again, since a new address takes time to go live |
| "That invite has expired" | The server was restarted. Ask the host for the new address |
| Your invite link shows you as a guest | Open the **Host (private)** address instead |
| Windows warns about **Start-Jam.cmd** | Choose **More info > Run anyway**. Windows warns about scripts from the internet |
| Volume slider does nothing on iPhone | iOS doesn't let web pages change the volume. Use the volume buttons |

## How it works

The server owns the queue and a playback clock. Each browser estimates how far its own clock is from the server's, then keeps its SoundCloud player lined up with where the song should be. The audio streams straight from SoundCloud to each listener and never passes through the host computer.

```
server/
  index.js        starts everything
  app.js          web server and WebSocket messages
  room.js         queue, permissions and playback clock
  soundcloud.js   looks up pasted links
  tunnel.js       opens the public address
public/
  app.js          the page
  player.js       keeps the SoundCloud player in sync
test/             run with npm test
Start-Jam.cmd, start-jam.command    double-click to start
Background.ps1                      start with no window
```

Built with Node.js, [`ws`](https://github.com/websockets/ws), [`cloudflared`](https://github.com/JacobLinCool/node-cloudflared) and plain JavaScript, with no build step.

## License

[MIT](LICENSE)

---

This is a personal project and isn't affiliated with SoundCloud, Spotify or Cloudflare.
