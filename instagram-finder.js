/* instagram-finder.js — who is worth a message, and nothing else.
 *
 * WHY THIS FILE EXISTS
 * Once a day the finder (supabase/functions/ig-finder) asks a search service
 * for Instagram accounts that match a few phrases, and gets back a pile of
 * profiles: company pages, job seekers, coaches selling courses, people in
 * other countries, and now and then the person we want, the owner of a US
 * staffing agency, on their own account. This file reads each profile's name
 * and bio and decides. It errs toward saying no: a wrong person costs the
 * owner a wasted message from an account that can only send a few a day.
 *
 * RULES FOR THIS FILE
 * - Pure. No database, no network, no clock, no randomness.
 * - Every global starts with `igf`.
 * - `function` declarations and `var` only, no `export`, no `import`: the
 *   tests run it into a vm context, and the edge function reads the SAME text
 *   through supabase/functions/ig-finder/brain.ts, which is this file plus one
 *   export line (tests/instagram-finder.test.mjs fails when the copy is stale).
 * - Nothing here throws.
 */

/* ---- what to search for ------------------------------------------- */

var IGF_BASES = [
  'staffing agency owner', 'staffing agency founder', 'staffing agency ceo', 'staffing company owner',
  'staffing firm founder', 'recruiting firm founder', 'recruiting agency owner', 'healthcare staffing owner',
  'nurse staffing agency owner', 'staffing ceo', 'staffing founder', 'recruitment agency founder'
];
var IGF_PLACES = [
  '', 'texas', 'florida', 'california', 'georgia', 'new york', 'houston', 'atlanta', 'dallas', 'miami',
  'chicago', 'north carolina', 'ohio', 'arizona', 'new jersey', 'virginia', 'tennessee', 'los angeles',
  'maryland', 'michigan'
];

/* Every phrase, in a fixed order: each base on its own first, then with each
   place. 240 of them, so four a day lasts two months before one repeats. */
function igfTerms(){
  var out = [], p, b;
  for (p = 0; p < IGF_PLACES.length; p++) {
    for (b = 0; b < IGF_BASES.length; b++) {
      out.push(IGF_PLACES[p] ? IGF_BASES[b] + ' ' + IGF_PLACES[p] : IGF_BASES[b]);
    }
  }
  return out;
}

/* The phrases for run number `n` (0, 1, 2…), `count` at a time, wrapping. */
function igfTermsFor(n, count){
  var all = igfTerms(), out = [], i;
  var c = Math.max(1, Math.min(Math.floor(Number(count)) || 4, 10));
  var start = (Math.max(0, Math.floor(Number(n)) || 0) * c) % all.length;
  for (i = 0; i < c; i++) out.push(all[(start + i) % all.length]);
  return out;
}

/* ---- reading a profile -------------------------------------------- */

function igfText(v){ return String(v == null ? '' : v); }

/* Letters, digits and ordinary punctuation only: emoji and symbols become a
   space, so "✨Founder" reads as "Founder". */
function igfPlain(s){
  return igfText(s).replace(/[^\x20-\x7EÀ-ɏ\n]/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

/* The person's name out of a display name such as
   "Michelle Jones | International Staffing Agency Owner". */
function igfPersonName(fullName){
  var s = igfPlain(fullName).split(/\s*[|•·:;(\[\n]\s*|\s+[-–—]\s+|,\s*/)[0].trim();
  s = s.replace(/^(dr|mr|mrs|ms|miss|coach|pastor|rev)\b\.?\s+/i, '');
  s = s.replace(/\b(mba|phr|sphr|rn|bsn|msn|lpn|dnp|np|phd|cpa|esq|jr|sr|ii|iii)\b\.?/gi, '').replace(/\s+/g, ' ').trim();
  return s.slice(0, 60);
}

var IGF_COMPANY_WORD = /staff|talent|recruit|hire|hiring|jobs?\b|career|\bhr\b|agency|group|\bllc\b|\binc\b|\bco\b|corp|solution|service|consult|partner|network|associate|personnel|workforce|employ|health|care\b|medical|nurs|official|team\b|usa\b|global|international|enterprise|ventures|holdings|media|studio|academy|institute|company/i;

/* Does the display name read as a person, not a company page? */
function igfIsPerson(fullName){
  var name = igfPersonName(fullName);
  if (!name || IGF_COMPANY_WORD.test(name)) return false;
  var words = name.split(' ');
  if (words.length < 1 || words.length > 4) return false;
  for (var i = 0; i < words.length; i++) {
    if (!/^[A-Za-zÀ-ɏ][A-Za-zÀ-ɏ'.-]*$/.test(words[i])) return false;
  }
  return name.replace(/[^A-Za-zÀ-ɏ]/g, '').length >= 3;
}

var IGF_STATES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT',
  delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA',
  kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI',
  minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC',
  'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
  'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
  virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY'
};
var IGF_CITIES = {
  houston: 'TX', dallas: 'TX', dfw: 'TX', austin: 'TX', 'san antonio': 'TX', 'fort worth': 'TX', 'el paso': 'TX',
  atlanta: 'GA', atl: 'GA', savannah: 'GA', miami: 'FL', orlando: 'FL', tampa: 'FL', jacksonville: 'FL',
  'fort lauderdale': 'FL', chicago: 'IL', nyc: 'NY', brooklyn: 'NY', manhattan: 'NY', 'los angeles': 'CA',
  'san diego': 'CA', 'san francisco': 'CA', 'bay area': 'CA', sacramento: 'CA', 'orange county': 'CA', socal: 'CA',
  phoenix: 'AZ', scottsdale: 'AZ', charlotte: 'NC', raleigh: 'NC', nashville: 'TN', memphis: 'TN', denver: 'CO',
  seattle: 'WA', boston: 'MA', philadelphia: 'PA', philly: 'PA', pittsburgh: 'PA', detroit: 'MI', 'las vegas': 'NV',
  vegas: 'NV', baltimore: 'MD', dmv: 'DC', 'washington dc': 'DC', 'washington d.c': 'DC', minneapolis: 'MN',
  'st louis': 'MO', 'st. louis': 'MO', 'kansas city': 'MO', columbus: 'OH', cleveland: 'OH', cincinnati: 'OH',
  indianapolis: 'IN', 'new orleans': 'LA', portland: 'OR', richmond: 'VA', newark: 'NJ', 'jersey city': 'NJ',
  milwaukee: 'WI', louisville: 'KY', 'oklahoma city': 'OK', tulsa: 'OK', 'salt lake': 'UT', birmingham: 'AL'
};
var IGF_CODES = ' AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY ';

/* The US state a bio points to, as two letters, or ''. A city is trusted
   before a bare state name, and "City, TX" before either. */
function igfState(text){
  var raw = igfPlain(text), low = raw.toLowerCase(), m, k;
  m = /,\s*([A-Z]{2})\b/.exec(raw);
  if (m && IGF_CODES.indexOf(' ' + m[1] + ' ') >= 0) return m[1];
  for (k in IGF_CITIES) {
    if (Object.prototype.hasOwnProperty.call(IGF_CITIES, k) && new RegExp('(^|[^a-z])' + k.replace(/\./g, '\\.') + '([^a-z]|$)').test(low)) return IGF_CITIES[k];
  }
  for (k in IGF_STATES) {
    if (Object.prototype.hasOwnProperty.call(IGF_STATES, k) && new RegExp('(^|[^a-z])' + k + '([^a-z]|$)').test(low)) return IGF_STATES[k];
  }
  m = /(?:^|[|•·/]|\bin\s|\bbased in\s)\s*([A-Z]{2})\s*(?:$|[|•·/\n])/.exec(raw);
  if (m && IGF_CODES.indexOf(' ' + m[1] + ' ') >= 0) return m[1];
  if (/(^|[^A-Za-z])LA([^A-Za-z]|$)/.test(raw)) return 'CA';
  return '';
}

var IGF_ABROAD = /\b(uk|u\.k|london|manchester|england|scotland|ireland|dublin|canada|toronto|vancouver|ontario|alberta|india|mumbai|delhi|bangalore|dubai|uae|abu dhabi|saudi|qatar|australia|sydney|melbourne|nigeria|lagos|abuja|ghana|kenya|nairobi|south africa|johannesburg|philippines|manila|pakistan|karachi|lahore|bangladesh|sri lanka|singapore|malaysia|jamaica|mexico|brazil|germany|france|spain|netherlands|poland|ukraine)\b/i;
var IGF_INDUSTRY = /staffing|recruit(ing|ment|er)s?\b|head ?hunt|talent (acquisition|agency|partner|solutions)|employment agency|workforce solutions|placement (agency|firm)/i;
var IGF_OWNER = /\b(owner|co-?owner|founder|co-?founder|ceo|c\.e\.o|president|principal|managing (partner|director)|i own|my (staffing|recruiting) (agency|firm|company))\b/i;
var IGF_SELLER = /start(ing)? (your|a|ur|ya) (own )?(staffing|recruit|nurse staffing|healthcare staffing|agency)|staffing (agency )?(coach|mentor|course|academy|blueprint|bootcamp|masterclass|consultant)|how to start|teach(ing|es)? (you|nurses|others|women|people)|helping (you|nurses|women|people) (start|launch|build)|course|ebook|e-book|masterclass|webinar|free (guide|training|class)/i;

/* The company a bio names after the owner word: "Founder of BPT Staffing".
   '' when it names an @account or nothing readable. */
function igfCompany(bio){
  var s = igfPlain(bio);
  var m = /(?:owner|founder|ceo|president|principal|managing partner|managing director)(?:\s*(?:&|and|\/|\+)\s*(?:owner|founder|ceo|president))?\s*(?:of|at)\s+(@?)([A-Za-z0-9&'. -]{3,70})/i.exec(s);
  if (!m || m[1]) return '';
  var words = m[2].split(/\s+(?:in|based|since|and|serving|helping|est\b)\s+|\s*[.]\s|\s{2,}|\n/i)[0].trim().split(' ').slice(0, 5);
  var name = words.join(' ').replace(/[ .,'&-]+$/, '');
  if (!/^[A-Z0-9]/.test(name) || name.length < 3) return '';
  if (/^(the|a|an|my|our|two|several|multiple)$/i.test(words[0]) && words.length < 2) return '';
  if (/^(a|an|my|our|two|several|multiple)\b/i.test(name)) return '';
  return name.slice(0, 80);
}

/* One profile in, a verdict out: {ok, why, prospect}. `row` is a search
   result: username, fullName, biography, followersCount, private. */
function igfJudge(row){
  var r = row || {};
  var handle = igfText(r.username).trim().toLowerCase().replace(/^@+/, '');
  var no = function(why){ return {ok: false, why: why, prospect: null}; };
  if (!/^[a-z0-9._]{1,30}$/.test(handle)) return no('no usable Instagram name');
  var bio = igfText(r.biography), full = igfText(r.fullName);
  var both = igfPlain(full + '\n' + bio);
  if (!IGF_INDUSTRY.test(both)) return no('does not mention staffing or recruiting');
  if (!IGF_OWNER.test(both)) return no('does not say they own or run it');
  if (IGF_SELLER.test(both)) return no('sells courses or coaching, not staffing');
  if (IGF_ABROAD.test(both) && !igfState(both)) return no('outside the United States');
  if (!igfIsPerson(full)) return no('a company page, not a person');
  var followers = Number(r.followersCount);
  if (isFinite(followers) && followers > 150000) return no('too large to read a message from a stranger');
  var owner = IGF_OWNER.exec(both);
  var name = igfPersonName(full);
  return {ok: true, why: '', prospect: {
    handle: handle,
    full_name: name,
    company: igfCompany(bio),
    role: owner ? owner[1].replace(/\b[a-z]/g, function(c){ return c.toUpperCase(); }).replace(/^Ceo$/i, 'CEO').slice(0, 40) : '',
    state: igfState(both),
    source_url: 'https://www.instagram.com/' + handle + '/',
    note: igfPlain(bio).replace(/\s*\n\s*/g, ' / ').slice(0, 240)
  }};
}

/* Every profile judged, the keepers returned once each, at most `max`. */
function igfPick(rows, max){
  var out = [], seen = {}, i, v;
  var cap = Math.max(1, Math.floor(Number(max)) || 60);
  for (i = 0; i < (rows || []).length && out.length < cap; i++) {
    v = igfJudge(rows[i]);
    if (!v.ok || seen[v.prospect.handle]) continue;
    seen[v.prospect.handle] = true;
    out.push(v.prospect);
  }
  return out;
}

/* ---- is the copy that is running the real one? --------------------- */

/* One long string made by running every rule over fixed profiles. The edge
   function hashes it on request; the same hash from this file proves the
   deployed copy is this text. */
function igfSelfTest(){
  var rows = [
    {username: 'Jane.R', fullName: 'Jane Rivera', biography: 'Founder of Apex Staffing Group. Dallas, TX. Mom of 3.', followersCount: 900},
    {username: 'missmichellejones', fullName: 'Michelle Jones | International Staffing Agency Owner', biography: 'Founder and President of @bptstaffing LA', followersCount: 221},
    {username: 'dr.ana', fullName: 'Dr. Ana Cruz, DNP', biography: 'CEO @carefirststaffing | Nurse staffing agency owner | Houston'},
    {username: 'elpasostaffing', fullName: 'El Paso Staffing Services', biography: 'Terry Navarrete President & CEO El Paso Staffing Services'},
    {username: 'coachkim', fullName: 'Kim Lee', biography: 'Staffing agency owner. Helping nurses start your own staffing agency. Free guide below'},
    {username: 'lon.rec', fullName: 'Tom Hill', biography: 'Founder, Hill Recruitment. London UK'},
    {username: 'bob', fullName: 'Bob Stone', biography: 'Recruiter at Aerotek. Dog dad.'},
    {username: 'chef.sam', fullName: 'Sam Park', biography: 'Founder of Park Bakery. Austin, TX'},
    {username: 'big', fullName: 'Lee Grant', biography: 'CEO of Grant Staffing', followersCount: 900000},
    {username: 'mike_owner', fullName: 'Mike', biography: 'Owner of 3 Way Staffing LLC in Atlanta. Husband. Father.'},
    {username: 'two', fullName: 'Ana Diaz', biography: 'Staffing agency owner. Miami, FL and Toronto'},
    {username: 'has space', fullName: 'A B', biography: 'staffing agency owner'}
  ];
  var out = [igfTerms().join('|')], i;
  for (i = 0; i < rows.length; i++) out.push(JSON.stringify(igfJudge(rows[i])));
  out.push(JSON.stringify(igfPick(rows, 3)));
  for (i = 0; i < 70; i += 7) out.push(igfTermsFor(i, 4).join('|'));
  var places = ['Phoenix AZ', 'based in OH', 'NYC', 'Charlotte', 'somewhere', 'St. Louis', 'Washington', 'New York'];
  for (i = 0; i < places.length; i++) out.push(igfState(places[i]));
  return out.join('\n');
}
