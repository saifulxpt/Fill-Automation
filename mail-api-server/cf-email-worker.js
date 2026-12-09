// Cloudflare Email Worker: forwards catch-all *@saifulinfo.com emails to your Proxmox Mail API.
// Set Worker Environment Variables in Cloudflare Dashboard:
//   MAIL_API_URL = https://mail-api.saifulinfo.com/api/inbound
//   MAIL_API_KEY = <same API_KEY as Proxmox docker-compose>

export default {
  async email(message, env) {
    const raw = await new Response(message.raw).text();
    const subject = message.headers.get('subject') || '';
    const res = await fetch(env.MAIL_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.MAIL_API_KEY
      },
      body: JSON.stringify({
        to: message.to,
        from: message.from,
        subject,
        raw: raw.slice(0, 200000)
      })
    });
    if (!res.ok) {
      message.setReject(`Upstream mail API rejected (${res.status})`);
    }
  }
};
