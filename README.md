<div align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="">
  <h1>SoundCloud Jam</h1>
  <p>Listen to SoundCloud with friends, in sync, from a server on your own laptop.<br>Like a Spotify Jam, but for SoundCloud.</p>
</div>

![A jam in progress: the current track on the left, the shared queue on the right](assets/screenshot.png)

## Features

- **Synced playback.** Everyone hears the same moment on their own device, and late joiners drop in at the right spot.
- **One shared queue.** Anyone can paste SoundCloud track or playlist links, including the short links from the mobile app.
- **Host controls.** The host runs playback, and can let guests control it too.
- **A link is all friends need.** The server opens a free public link, so they can join from anywhere without an account or an install.
- **No API key.** It uses SoundCloud's own embedded player and public link lookup.

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer.

```sh
git clone https://github.com/npyrz/soundcloud-jam.git
cd soundcloud-jam
npm install
npm start
```

1. Open http://localhost:3000, type your name and start a jam.
2. Wait for the terminal to say the public link is ready, which can take up to a minute.
3. Press **Copy invite link** in the jam and send it to your friends.
4. Paste SoundCloud links to fill the queue.

The first start downloads Cloudflare's `cloudflared` program into `node_modules`. It provides the public link.

## Who can do what

| Action | Host | Guest | Guest, with **Guests can control playback** on |
| --- | :---: | :---: | :---: |
| Add songs | ✓ | ✓ | ✓ |
| Remove their own songs | ✓ | ✓ | ✓ |
| Play, pause, seek, skip | ✓ | | ✓ |
| Reorder the queue, remove any song | ✓ | | ✓ |
| Turn guest controls on or off | ✓ | | |

The host is whoever started the jam, in the browser they started it from.

## Commands

| Command | What it does |
| --- | --- |
| `npm start` | Runs the server and opens a public link |
| `npm run local` | Runs without a public link |
| `npm test` | Runs the tests |

The server uses port 3000. To change it, set `PORT`:

```sh
PORT=4000 npm start               # macOS, Linux, Git Bash
$env:PORT=4000; npm start         # PowerShell
```

## Limits

- **Your laptop has to stay awake.** If it sleeps, the jam drops out.
- **Jams aren't saved.** Stopping the server ends the jam, and the public link changes on every start.
- **Anyone with the link can join,** so share it only with people you want there.
- **Some tracks won't play, or are cut to a preview.** SoundCloud's own rules apply, including Go+ and country limits.
- **Playlists** add up to 100 songs at a time. The queue holds 200.
- **Browsers:** tested in desktop Chrome. Sound in Firefox, in Safari and on phones hasn't been confirmed yet.

## Troubleshooting

| Problem | Try this |
| --- | --- |
| No sound after joining | Press **Listen along**, or press play in the SoundCloud player itself |
| "SoundCloud's player was blocked" | Turn off your ad blocker for the page and reload |
| A friend sees "site not found" | Wait a minute and try again, since a new link takes time to go live |
| "This jam is over" | The server was restarted. Ask the host for a new link |
| "Port 3000 is already in use" | Close the other server, or set `PORT` as shown above |
| Volume slider does nothing on iPhone | iOS doesn't let web pages change the volume. Use the volume buttons |

## How it works

The server owns the queue and a playback clock. Each browser estimates how far its own clock is from the server's, then keeps its SoundCloud player lined up with where the song should be. The audio streams straight from SoundCloud to each listener and never passes through your laptop.

```
server/
  index.js        starts everything
  app.js          web server and WebSocket messages
  room.js         queue, permissions and playback clock
  soundcloud.js   looks up pasted links
  tunnel.js       opens the public link
public/
  app.js          the page
  player.js       keeps the SoundCloud player in sync
test/             run with npm test
```

Built with Node.js, [`ws`](https://github.com/websockets/ws), [`cloudflared`](https://github.com/JacobLinCool/node-cloudflared) and plain JavaScript, with no build step.

## License

[MIT](LICENSE)

---

This is a personal project and isn't affiliated with SoundCloud, Spotify or Cloudflare.
