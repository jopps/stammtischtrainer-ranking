/*
 * Kader der Brack Super League von der öffentlichen sfl.ch-Schnittstelle.
 * Wird von der Railway-Fassung (server.js) und der Vercel-Funktion genutzt,
 * damit die Abfrage nur an einer Stelle gepflegt wird.
 */
const ENDPOINT = 'https://origins-webex-orchestrator.origins-digital.com/trpc/playerList.getAll?input=';
const HEADERS = { 'content-type': 'application/json', 'x-account-key': 'Os-hXumIK' };
const COMPETITION = 'e0lck99w8meo9qoalfrxgo33o';
const PAGE = 99;

const POS_DE = {
  Goalkeeper: 'Torwart', Defender: 'Verteidiger',
  Midfielder: 'Mittelfeldspieler', Attacker: 'Stürmer'
};

async function page(after) {
  const input = { competitionProviderId: COMPETITION, sortKey: 'lastName', language: 'de', order: 'asc', limit: PAGE };
  if (after) input.after = after;
  const r = await fetch(ENDPOINT + encodeURIComponent(JSON.stringify(input)), { headers: HEADERS });
  if (!r.ok) throw new Error('sfl.ch antwortete mit HTTP ' + r.status);
  const j = await r.json();
  if (j.error) throw new Error('sfl.ch: ' + String(j.error.message || '').slice(0, 120));
  return j.result.data;
}

async function fetchRoster() {
  const seen = new Set();
  const rows = [];
  let after, total = 0, guard = 0;
  do {
    const d = await page(after);
    total = d.totalItemsCount;
    for (const p of d.players) {
      const key = p.providerId || p.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const name = [p.firstName, p.lastName].filter(Boolean).join(' ').trim();
      if (!name) continue;
      rows.push({
        name,
        team: p.teamName || '',
        position: POS_DE[p.position] || p.position || '',
        birth: (p.dateOfBirth || '').slice(0, 10),
        photo: p.profilePicture || p.profilePictureThumb || ''
      });
    }
    after = d.cursor && d.cursor.after;
  } while (after && rows.length < total && ++guard < 20);
  return rows;
}

module.exports = { fetchRoster };
