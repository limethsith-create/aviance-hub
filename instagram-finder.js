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
/* The industry check: does this profile mention ANY B2B industry that Aviance
   can serve? Aviance books sales meetings for companies with $10K+ deals. */
var IGF_INDUSTRY = /staffing|recruit(ing|ment|er)s?\b|head ?hunt|talent (acquisition|agency|partner|solutions)|employment agency|workforce solutions|placement (agency|firm)|executive search|search firm|b2b|saas\b|marketing agency|digital agency|seo agency|branding agency|web design|consulting firm|management consulting|insurance agency|managed services|\bmsp\b|it services|cybersecurity|commercial (real estate|cleaning|construction)|logistics|freight broker|trucking|cold email|lead gen|outbound sales|business development/i;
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

/* ---- who is NOT a buyer, whatever else the profile says ------------ */

/* Each of these is a hard no. They are checked before any scoring. */

/* Sells TO staffing agencies: software, lead generation, marketing, funding.
   A competitor or a vendor, never a buyer of booked sales meetings. */
var IGF_VENDOR = /\b(i|we) help(ing)? (staffing|recruit\w*|agency|agencies)|helping (staffing|recruit\w*) (agenc|firm|owner|compan|founder|ceo|leader)|(for|to) (staffing|recruit(ing|ment)) (agenc|firm|owner|compan|founder|ceo|leader)|(staffing|recruit(ing|ment)|agency) (software|saas|platform|crm|ats|app|automation|tech)\b|\b(software|saas|platform|crm|ats|app) for (staffing|recruit)|lead[- ]?gen(eration)?\b|appointment[- ]sett|book(ing|s)? (you )?(sales )?(meetings|appointments|calls) for|(more|new) clients for (your )?(staffing|recruit|agency)|(scale|grow|10x) your (staffing|recruit\w*|agency)|(marketing|advertising|seo|ads|growth|web design) agency|done[- ]for[- ]you/i;

/* Multi-level marketing and "work from home" recruiters: they recruit a
   downline, they do not run a staffing agency. */
var IGF_MLM = /work(ing)? from (home|anywhere|your phone)|\bwfh\b|network market|\bmlm\b|join my team|passive income|side hustle|be your own boss|financial freedom|residual income|ask me how|dm (me )?(to join|for info|"?info"?|how)|downline|team builder|primerica|amway|herbalife|world financial group|\bwfg\b|monat|arbonne/i;

/* Looking for work, not running a company. */
var IGF_SEEKER = /open ?to ?work|looking for (a |my next |my |new |the next )?(job|role|work|position|opportunit)|seeking (a |my next |new )?(job|role|position|opportunit|employment)|job ?seeker|\baspiring\b|future (ceo|founder|owner|recruiter|entrepreneur)|unemployed|laid off|hire me\b/i;
var IGF_STUDENT = /\bstudents?\b|\bundergrad|class of '?\d\d|\bfreshman\b|\bsophomore\b|\bc\/o '?\d\d/i;

/* An account that is a feed of job adverts or a job board. */
var IGF_JOBFEED = /job (alerts?|board|boards|feed|listings?|postings?|updates?)|(daily|new|latest|remote|local) jobs\b|jobs (daily|posted|updated|near you)|\d+\+? (open )?(jobs|vacancies)|vacanc(y|ies)/i;

/* ---- how well the profile fits: evidence, added up ----------------- */

/* THE TABLE. Fit is the sum of the rows that apply, cut to 0–100. Every row
   is something the search result itself shows; a field the search did not
   return adds nothing and takes nothing away. Nothing here knows who will
   buy: a high number means "clearly reads as the owner of a real, small,
   US staffing agency", and no more than that. */
var IGF_W = {
  owner:     25,   /* says owner / founder / CEO / president / principal / managing partner */
  tied:       8,   /* ...and the title sits next to the staffing words ("staffing agency owner", "Founder of X Staffing") */
  agency:    18,   /* names an agency, firm or niche: staffing agency, recruiting firm, nurse staffing, temp agency...
                      (not counted for an employee: that agency is their employer's) */
  b2b_biz:   16,   /* runs a B2B service business that is not staffing (SaaS, marketing agency, consulting, etc.) */
  niche:      4,   /* says which kind: healthcare, light industrial, IT... A niche is a real business detail */
  company:    8,   /* the bio names the company (igfCompany reads one) */
  website:    8,   /* links to a site of their own (not Linktree, not another social page) */
  us:         8,   /* a US city or state is in the profile */
  band:       6,   /* 150 to 25,000 followers: the size of a small owner's own account */
  business:   3,   /* Instagram marks it a business account */
  category:   8,   /* ...and files it under staffing / employment / recruiting / business services */
  inhouse:  -25,   /* recruiter, talent acquisition, HR or account manager at a company, with a title not tied to staffing */
  jobad:    -12,   /* the bio is an advert to candidates: "now hiring", "apply today" */
  private:  -15,   /* private account: a message still lands in requests, but nothing can be checked */
  tiny:     -12,   /* under 50 followers: new or dormant */
  noposts:  -10,   /* has never posted */
  huge:     -15,   /* over 100,000 followers: a brand or an influencer, not a small owner */
  verified:  -5    /* blue badge: usually a large brand */
};
/* Under this, a profile that broke no hard rule is still left out.
   Why 35: the title by itself is 25, and the title with one small fact
   behind it (a state, a company name, or sitting next to "staffing") is 33.
   Neither says "runs an agency". The title with an agency named is 43, and
   with two small facts 41. In the test table (tests/instagram-finder.test.mjs)
   nobody who should be left out scores above 34 and nobody who should get in
   scores under 47, so 35 sits at the bottom of that gap: one fact is not
   enough, two are, and a penalty (private, dormant) has to be outweighed. */
var IGF_FIT_FLOOR = 35;

var IGF_AGENCY = /staffing (agency|agencies|firm|company|group|services?|solutions|business|partners)|(recruit(ing|ment)|search|placement|employment|temp(orary)?|talent|personnel) (agency|agencies|firm|company)|executive search|workforce solutions|head ?hunting firm/i;

/* B2B service businesses beyond staffing that could buy booked meetings.
   Only counted when paired with an owner title. */
var IGF_B2B_BIZ = /\b(saas|b2b|marketing agency|digital (agency|marketing)|seo (agency|company)|branding (agency|studio|firm)|web (design|dev\w*) (agency|firm|studio|company)|consulting (firm|company|group)|management consult\w*|insurance agency|insurance (broker|company)|financial (advisor|advisory|planner|services)|managed services|msp\b|it (services|solutions|consulting|company)|cyber ?security (firm|company)|commercial (real estate|cleaning|services)|logistics (company|firm)|freight (broker|brokerage)|trucking (company|firm)|construction (company|firm)|law firm|accounting (firm|company|practice)|bookkeeping (firm|company))\b/i;
var IGF_NICHES = [
  [/(health ?care|medical|nurs\w*|allied health|home ?care|clinical|caregiver|cna|travel nurse)\s+(\w+\s+)?(staffing|recruiting|recruitment|placement)/i, 'healthcare staffing'],
  [/(light industrial|industrial|warehouse|manufacturing|logistics)\s+(\w+\s+)?(staffing|recruiting|recruitment|placement)/i, 'light industrial staffing'],
  [/\b(it|tech|technical|technology|engineering)\s+(staffing|recruiting|recruitment|placement)/i, 'IT staffing'],
  [/(hospitality|event|events|hotel|restaurant)\s+(staffing|recruiting|recruitment)/i, 'hospitality staffing'],
  [/(construction|skilled trades?|trades)\s+(staffing|recruiting|recruitment)/i, 'skilled trades staffing'],
  [/(trucking|cdl|driver|drivers)\s+(staffing|recruiting|recruitment)/i, 'driver staffing'],
  [/(legal|accounting|finance|education|teacher|dental|pharmacy)\s+(staffing|recruiting|recruitment)/i, 'specialist staffing'],
  [/executive search/i, 'executive search']
];
var IGF_OWNER_WORDS = '(?:owner|co-?owner|founder|co-?founder|ceo|c\\.e\\.o|president|principal|managing (?:partner|director))';
var IGF_TRADE_WORDS = '(?:staffing|recruit\\w*|placement|personnel|workforce|talent|\\bsearch\\b|employment|\\btemp\\b)';
/* The title and the trade in one breath: no full stop, bar or line between. */
var IGF_TIED = new RegExp('\\b' + IGF_OWNER_WORDS + '\\b[^.|\\n]{0,45}' + IGF_TRADE_WORDS + '|' + IGF_TRADE_WORDS + '[^.|\\n]{0,30}\\b' + IGF_OWNER_WORDS + '\\b|\\bmy (staffing|recruiting) (agency|firm|company)|\\bi own\\b[^.|\\n]{0,30}' + IGF_TRADE_WORDS, 'i');
var IGF_INHOUSE = /\b(recruiter|sourcer|talent acquisition|talent partner|account (manager|executive)|hr (manager|generalist|business partner|director|coordinator)|human resources|recruiting (manager|coordinator|lead)|staffing (coordinator|specialist|manager)|branch manager)\b/i;
var IGF_JOBAD = /(now|we are|we're|were|currently|always|urgently) hiring|hiring (now|today|immediately|cnas?|rns?|lpns?|nurses|drivers)|apply (now|today|here|below|online|via|at)\b|link in bio to apply|#hiring|open positions/i;
/* A link that is not a site of their own. */
var IGF_NOT_A_SITE = /linktr\.ee|linkin\.bio|beacons\.ai|lnk\.bio|stan\.store|bio\.site|bio\.link|campsite\.bio|taplink|instagram\.com|facebook\.com|fb\.me|tiktok\.com|youtube\.com|youtu\.be|linkedin\.com|twitter\.com|x\.com|wa\.me|whatsapp|t\.me|calendly\.com|bit\.ly|cash\.app|paypal|onlyfans|indeed\.com|ziprecruiter|glassdoor/i;

/* A count the search returned, or NaN when it returned none. (Number(null)
   is 0, and "no followers" is not what a missing field means.) */
function igfCount(v){
  if (v == null || v === '' || typeof v === 'boolean') return NaN;
  var n = Number(v);
  return isFinite(n) && n >= 0 ? n : NaN;
}

/* How clearly a profile reads as the owner of a real, small US staffing
   agency: {fit: 0–100, reasons: [short strings, strongest first]}.
   `row` is one search result as Apify returns it. Fields read: fullName,
   biography, externalUrl, followersCount, postsCount, private, verified,
   isBusinessAccount, businessCategoryName. Any of them may be missing. */
function igfFit(row){
  var r = row || {};
  var bio = igfText(r.biography), full = igfText(r.fullName);
  var both = igfPlain(full + '\n' + bio);
  var got = [], i, m;
  var add = function(key, reason){ got.push({w: IGF_W[key], reason: reason, at: got.length}); };

  var owner = IGF_OWNER.exec(both);
  var tied = !!owner && IGF_TIED.test(both);
  if (owner) add('owner', /^(ceo|c\.e\.o)$/i.test(owner[1]) ? 'CEO' : owner[1].toLowerCase());
  /* an employee's bio names an agency too: the one they work for */
  var inhouse = IGF_INHOUSE.test(both) && !tied;

  var niche = '';
  for (i = 0; i < IGF_NICHES.length && !niche; i++) if (IGF_NICHES[i][0].test(both)) niche = IGF_NICHES[i][1];
  m = IGF_AGENCY.exec(both);
  if (inhouse) { /* no credit for the employer's agency */ }
  else if (niche) { add('agency', niche === 'executive search' ? 'executive search firm' : niche + ' agency'); add('niche', 'names a niche'); }
  else if (m) add('agency', m[0].toLowerCase());

  /* B2B service business that is not staffing — only credit when they own it */
  if (owner && !inhouse && !m && !niche) {
    var b2b = IGF_B2B_BIZ.exec(both);
    if (b2b) add('b2b_biz', b2b[0].toLowerCase().replace(/\b[a-z]/g, function(c){ return c.toUpperCase(); }));
  }

  if (igfCompany(bio)) add('company', 'names their company');
  var url = igfText(r.externalUrl).trim();
  if (/^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(url) && !IGF_NOT_A_SITE.test(url)) add('website', 'has a website');
  var state = igfState(both);
  if (state) add('us', 'in ' + state);

  var followers = igfCount(r.followersCount);
  if (followers < 50) add('tiny', 'almost no followers');
  else if (followers > 100000) add('huge', 'very large following');
  else if (followers >= 150 && followers <= 25000) add('band', 'small-owner sized following');
  if (r.isBusinessAccount === true) add('business', 'business account');
  var cat = igfText(r.businessCategoryName).toLowerCase();
  if (/staffing|employment|recruit/i.test(cat)) add('category', 'listed as an employment business');
  else if (/consult|marketing|advertising|insurance|financial|legal|accounting|technology|software|construction|logistics|real estate|cleaning|professional services|business service/i.test(cat) && owner) add('category', 'listed as a business service');
  if (tied) add('tied', 'title is about the staffing business');

  if (inhouse) add('inhouse', 'reads as an employee, not the owner');
  if (IGF_JOBAD.test(both)) add('jobad', 'bio is a job advert');
  if (r.private === true) add('private', 'private account');
  if (igfCount(r.postsCount) === 0) add('noposts', 'no posts');
  if (r.verified === true) add('verified', 'verified badge');

  var sum = 0;
  for (i = 0; i < got.length; i++) sum += got[i].w;
  got.sort(function(a, b){ return (Math.abs(b.w) - Math.abs(a.w)) || (a.at - b.at); });
  var reasons = [];
  for (i = 0; i < got.length; i++) reasons.push(got[i].reason);
  return {fit: Math.max(0, Math.min(100, Math.round(sum))), reasons: reasons};
}

/* The strongest two or three reasons on one line, 140 characters at most. */
function igfWhy(reasons){
  var out = '', i, next;
  for (i = 0; i < (reasons || []).length && i < 3; i++) {
    next = out ? out + ' · ' + reasons[i] : igfText(reasons[i]);
    if (next.length > 140) break;
    out = next;
  }
  return out;
}

/* One profile in, a verdict out: {ok, why, fit, prospect}. `row` is a search
   result as Apify returns it (see igfFit for the fields). When ok, `why` is
   the evidence in a line; when not, it is the reason they were left out. */
function igfJudge(row){
  var r = row || {};
  var handle = igfText(r.username).trim().toLowerCase().replace(/^@+/, '');
  var no = function(why, fit){ return {ok: false, why: why, fit: fit || 0, prospect: null}; };
  if (!/^[a-z0-9._]{1,30}$/.test(handle)) return no('no usable Instagram name');
  var bio = igfText(r.biography), full = igfText(r.fullName);
  var both = igfPlain(full + '\n' + bio);
  if (!IGF_INDUSTRY.test(both)) return no('does not mention a B2B industry');
  if (!IGF_OWNER.test(both)) return no('does not say they own or run it');
  if (IGF_SELLER.test(both)) return no('sells courses or coaching, not running a business');
  if (IGF_VENDOR.test(both)) return no('sells to staffing agencies, does not run one');
  if (IGF_MLM.test(both)) return no('network marketing or work-from-home recruiting');
  if (IGF_SEEKER.test(both)) return no('looking for a job');
  if (IGF_STUDENT.test(both)) return no('a student');
  if (IGF_JOBFEED.test(both)) return no('a feed of job adverts');
  if (IGF_ABROAD.test(both) && !igfState(both)) return no('outside the United States');
  if (!igfIsPerson(full)) return no('a company page, not a person');
  var followers = igfCount(r.followersCount);
  if (followers > 150000) return no('too large to read a message from a stranger');
  var f = igfFit(r);
  if (f.fit < IGF_FIT_FLOOR) return no('not enough sign they run an agency', f.fit);
  var why = igfWhy(f.reasons);
  var owner = IGF_OWNER.exec(both);
  var name = igfPersonName(full);
  return {ok: true, why: why, fit: f.fit, prospect: {
    handle: handle,
    full_name: name,
    company: igfCompany(bio),
    role: owner ? owner[1].replace(/\b[a-z]/g, function(c){ return c.toUpperCase(); }).replace(/^Ceo$/i, 'CEO').slice(0, 40) : '',
    state: igfState(both),
    source_url: 'https://www.instagram.com/' + handle + '/',
    note: igfPlain(bio).replace(/\s*\n\s*/g, ' / ').slice(0, 240),
    fit: f.fit,
    why: why
  }};
}

/* Every profile judged, the keepers once each, best fit first (people with
   the same fit stay in the order the search gave them), at most `max`. */
function igfPick(rows, max){
  var kept = [], out = [], seen = {}, i, v;
  var cap = Math.max(1, Math.floor(Number(max)) || 60);
  for (i = 0; i < (rows || []).length; i++) {
    v = igfJudge(rows[i]);
    if (!v.ok || seen[v.prospect.handle]) continue;
    seen[v.prospect.handle] = true;
    kept.push({p: v.prospect, at: kept.length});
  }
  kept.sort(function(a, b){ return (b.p.fit - a.p.fit) || (a.at - b.at); });
  for (i = 0; i < kept.length && i < cap; i++) out.push(kept[i].p);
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
    {username: 'has space', fullName: 'A B', biography: 'staffing agency owner'},
    {username: 'dana.w', fullName: 'Dana Whitfield, RN', biography: 'Founder & CEO of BrightCare Staffing\nHealthcare staffing agency | Nurses, CNAs\nCharlotte, NC', externalUrl: 'https://brightcarestaffing.com', followersCount: 2140, postsCount: 212, private: false, verified: false, isBusinessAccount: true, businessCategoryName: 'Employment Agency'},
    {username: 'sam.ortiz', fullName: 'Sam Ortiz', biography: 'Managing Partner at Ortiz & Vale Executive Search. Chicago.', externalUrl: 'https://linktr.ee/samortiz', followersCount: 390},
    {username: 'ceo.only', fullName: 'Rita Flores', biography: 'CEO. Staffing.'},
    {username: 'omar', fullName: 'Omar Reed', biography: 'Founder. Staffing. Texas', followersCount: null},
    {username: 'private.pat', fullName: 'Pat Lowell', biography: 'Owner, Lowell Staffing Agency. Tampa, FL', followersCount: 320, private: true},
    {username: 'dormant', fullName: 'Nia Brooks', biography: 'Founder of Brooks Nurse Staffing Agency. Baltimore', followersCount: 8, postsCount: 0, private: true},
    {username: 'inhouse', fullName: 'Brian Wolfe', biography: 'CEO of my own life. Technical recruiter at Insight Global staffing. Phoenix AZ', followersCount: 900},
    {username: 'vendor', fullName: 'Raj Mehta', biography: 'Founder of ShiftPilot | Staffing software for agencies. Austin, TX'},
    {username: 'leadgen', fullName: 'Kyle Brandt', biography: 'CEO at Brandt Growth. We help staffing agencies book 20 sales meetings a month. Miami, FL'},
    {username: 'mlm', fullName: 'Tasha Green', biography: 'CEO of my future. Recruiting moms to work from home. Join my team! Georgia'},
    {username: 'seeker', fullName: 'Jo Bennett', biography: 'Former staffing agency owner. Open to work. NYC'},
    {username: 'student', fullName: 'Sid Patel', biography: 'Founder of campus recruiting club. Business student. Ohio'},
    {username: 'feed', fullName: 'Luis Vega', biography: 'Founder. Staffing job alerts for Texas. New jobs daily'},
    {username: 'hank', fullName: 'Hank Morris', biography: 'Owner of Morris Driver Staffing. CDL staffing agency. Now hiring drivers, apply today. Nashville', followersCount: 950},
    {username: 'famous', fullName: 'Andre Wallace', biography: 'Founder of Wallace Staffing Group. Atlanta, GA', followersCount: 120000, verified: true}
  ];
  var out = [igfTerms().join('|')], i;
  for (i = 0; i < rows.length; i++) out.push(JSON.stringify(igfJudge(rows[i])) + JSON.stringify(igfFit(rows[i])));
  out.push(JSON.stringify(igfPick(rows, 3)));
  out.push(JSON.stringify(igfPick(rows, 60)));
  out.push(IGF_FIT_FLOOR + ' ' + JSON.stringify(IGF_W));
  for (i = 0; i < 70; i += 7) out.push(igfTermsFor(i, 4).join('|'));
  var places = ['Phoenix AZ', 'based in OH', 'NYC', 'Charlotte', 'somewhere', 'St. Louis', 'Washington', 'New York'];
  for (i = 0; i < places.length; i++) out.push(igfState(places[i]));
  return out.join('\n');
}
