// Opens a free Cloudflare "quick tunnel" so friends outside your network can join.
import { Resolver, resolve4, resolveNs } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Tunnel, bin, install } from 'cloudflared';

const DNS_WAIT_MS = 45_000;

// A new link takes a few seconds to appear in DNS. Anyone who opens it too soon
// gets "site not found", and their device may remember that for a while. Ask
// Cloudflare's own nameservers, so that checking doesn't cache a miss either.
async function waitForDns(hostname) {
  const deadline = Date.now() + DNS_WAIT_MS;
  try {
    const names = await resolveNs(hostname.split('.').slice(-2).join('.'));
    const servers = (await Promise.all(names.map((n) => resolve4(n)))).flat();
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers(servers);
    while (Date.now() < deadline) {
      try {
        await resolver.resolve4(hostname);
        return true;
      } catch {
        await sleep(1000);
      }
    }
  } catch {
    // Some networks block direct DNS lookups.
  }
  return false;
}

export async function openTunnel(port, { onExit }) {
  if (!existsSync(bin)) {
    console.log('  First run: downloading cloudflared from Cloudflare (about 60 MB)...');
    await install(bin);
  }
  const tunnel = Tunnel.quick(`http://127.0.0.1:${port}`);
  // Never leave the tunnel running without us, even if we quit while it's opening.
  process.once('exit', () => tunnel.stop());
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      tunnel.stop();
      reject(new Error('Cloudflare took too long to answer'));
    }, 30_000);
    const fail = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    // Wait for the edge connection too: the link is printed before it works.
    let link;
    tunnel.once('url', (u) => (link = u));
    tunnel.once('connected', () => {
      clearTimeout(timer);
      link ? resolve(link) : reject(new Error('Cloudflare gave no link'));
    });
    tunnel.once('error', fail);
    tunnel.once('exit', (code) => fail(new Error(`cloudflared stopped (code ${code})`)));
  });
  tunnel.on('error', () => {});
  tunnel.once('exit', onExit);
  const live = await waitForDns(new URL(url).hostname);
  return { url, live };
}
