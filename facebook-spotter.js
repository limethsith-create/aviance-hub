/* facebook-spotter.js — which Facebook post is somebody asking for clients,
 * and what to say back. Nothing else.
 *
 * WHY THIS FILE EXISTS
 * The owner is in Facebook groups for staffing owners and small businesses.
 * Now and then somebody there writes "is there someone I can pay to get me
 * contracts" or "I have had my agency a year and no luck". That person is
 * asking for exactly what Aviance sells. Around it sit hundreds of other
 * posts: people selling leads, job seekers, job adverts, admin posts, people
 * who have no business yet. A Chrome add-on reads the groups feed every half
 * hour and hands each post to this file. This file says yes or no, and for a
 * yes it writes the reply the owner will paste in BY HAND.
 *
 * It errs toward saying no. A wrong alert at 3am costs more than a post
 * missed: the owner stops trusting the alert, and then the real one is missed
 * too. When a post reads both like somebody asking and somebody selling, it
 * is treated as selling.
 *
 * RULES FOR THIS FILE
 * - Pure. No page, no network, no clock, no randomness that is not seeded.
 * - Every global starts with `fbs` (or FBS_ for the word lists).
 * - `function` declarations and `var` only, no `export`, no `import`, no
 *   `window`: the SAME text runs in the tests (node:vm), in the hub page, and
 *   in the add-on, which loads extension/aviance-spotter/spotter-brain.js, a
 *   copy of this file made by: node tests/facebook-spotter.test.mjs --write-brain
 *   (the test fails when that copy is stale).
 * - Nothing here throws.
 * - Nothing here posts, comments or messages. It only reads text and returns text.
 */

/* ---- cleaning what Facebook hands over ----------------------------- */

function fbsText(v){ return String(v == null ? '' : v); }

/* Words Facebook's own buttons leave at the end of a post's text. */
var FBS_TAIL = /(?:\s|^)(?:see more|see less|see original|see translation|shared post|write a public comment(?:…|\.{3})?|write an answer(?:…|\.{3})?|write a comment(?:…|\.{3})?|write a reply(?:…|\.{3})?|most relevant|top comments|all comments|all reactions:?|view (?:more|all|\d+)(?: more| previous)? (?:comments?|answers?|repl(?:y|ies))|like|comment|share|send|reply|follow|\d+[.,]?\d*[km]? (?:comments?|shares?|likes?|answers?|reactions?|views?)|[·•|])\s*$/i;
/* A bare number at the very end is a count of reactions, but only once a
   button was found after it: "since 2021" at the end of a sentence stays. */
var FBS_TAIL_COUNT = /(?:\s|^)\d+[.,]?\d*[km]?\s*$/i;

/* A post's text with Facebook's junk taken out:
   - the invisible filler characters it scatters to defeat readers like this one
   - the placeholder word "Facebook" repeated where the time of the post goes
   - the scrambled time ("S s p o n t d r o e 4 f l p c 2 3")
   - the buttons under the post ("See more", "Write a public comment…", "12 comments")
   and every run of spaces and line breaks made into one space. */
function fbsClean(text){
  var s = fbsText(text);
  s = s.replace(/[͏­؜᠎​-‏‪-‮⁠-⁤﻿]/g, '');
  s = s.replace(/[  -   　]/g, ' ');
  s = s.replace(/\s+/g, ' ');
  s = s.replace(/(?:^| )(?:Facebook[ ·]*){2,}/g, ' ');
  /* six or more lone letters or digits in a row is the scrambled time, never a sentence */
  s = s.replace(/(?:^| )(?:[A-Za-z0-9] ){5,}[A-Za-z0-9](?= |$)/g, function(run){
    /* a post that starts "I need…" straight after the scramble keeps its "I" */
    return /[a-z0-9] I$/.test(run) ? ' I' : ' ';
  });
  s = s.replace(/\s+/g, ' ').trim();
  var before, guard = 0, cut = false;
  do {
    before = s;
    s = s.replace(FBS_TAIL, '');
    if (s !== before) cut = true;
    else if (cut) s = s.replace(FBS_TAIL_COUNT, '');
    s = s.replace(/[\s·•|]+$/, '');
    guard++;
  } while (s !== before && guard < 12);
  /* the dots Facebook leaves where it cut a long post */
  s = s.replace(/\s*(?:…|\.{3,})$/, '');
  return s.trim();
}

/* ---- one stable name for one post ---------------------------------- */

/* FNV-1a, 32 bits: small, quick, the same answer everywhere. Not a secret. */
function fbsHash(str, start){
  var h = (start == null ? 0x811c9dc5 : start) >>> 0, s = fbsText(str), i;
  for (i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/* A short id for a post: the group, the author, and the first 80 letters of
   what they wrote. The same post seen at the next scan, or seen once cut short
   and once opened with "See more", gets the same id, so the owner is told
   about it once. */
function fbsKey(post){
  var p = post || {};
  var words = fbsClean(p.text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').slice(0, 80);
  var base = fbsText(p.group_id).trim() + '|' + fbsText(p.author_id).trim() + '|' + words;
  return 'fb' + fbsHash(base).toString(36) + fbsHash(base, 0x9747b28c).toString(36);
}

/* ---- the judge ------------------------------------------------------ */

/* Somebody selling: to them, to anybody. Checked first, and it wins. */
var FBS_SELLER = [
  [/\b(i|we) (help|helped|offer|specialize|specialise|guarantee)\b/, 'says what they offer'],
  [/\b(i|we)('ll| will| can) (get|help|bring|book|find|show|teach|send|deliver|generate|build|set up|connect|run|do|handle|manage|write|fill) (you|u|your|ur)\b/, 'promises to do it for the reader'],
  [/\b(who|any(one|body)|any (agency|agencies|owners?|recruiters?)) (here |else |in here |out there )?(needs?|wants?|looking for|is looking for|interested in|in need of)\b/, 'asks who needs what they sell'],
  [/\b(i|we) (do|run|handle|manage|write|send|build|set up|book|generate|deliver) [^.?!]{0,40}\bfor (staffing|recruit\w+|agenc\w+|clients|firms|owners|b2b)\b/, 'says what they do for agencies'],
  [/\b\d+\+? ?(years?|yrs?)('| of)? ?experience\b/, 'lists their experience'],
  [/\b(dm|pm|inbox|message|text|call|email|contact|whatsapp|ping) (me|us) (for|to (get|learn|book|schedule|see|know|find)|if (you|u|ur|you're|your) )/, 'asks the reader to message them for something'],
  [/\b(seed list|verified (contacts|leads|emails|data)|b2[bc] (leads|lists?|data|database|seed)|(email|lead|contact|mailing) lists?\b|database of)\b/, 'sells a contact list'],
  [/\b(available for hire|for hire|hire me|open to (work|new clients)|(my|our) services|taking (on )?new clients|accepting (new )?clients|our (team|agency|company|firm) (can|will|offers|provides|helps|specializes|is ready))\b/, 'offers their own services'],
  [/\b(offshore|outsourc\w+ (partner|company|team|service)|sourcing partner|white.?label|virtual assistants?)\b/, 'offers outsourcing'],
  [/\b(do|are|did|have|does) (you|u|y'?all|your (agency|business|company)) (still )?(need|want|struggl\w*|looking|tired|ready|have trouble|having trouble|wish)\b/, 'asks the reader whether they need something'],
  [/\b(grow|scale|boost|fill|skyrocket|transform|10x|double|helping|help) (your|ur) (staffing |recruiting |healthcare )?(business|agency|company|firm|pipeline|calendar|revenue|sales|team)\b/, 'talks about the reader\'s business'],
  [/\b(looking for|seeking|searching for|any|calling all|attention|to all) ((the|my|our|us|more|new|small|us based|healthcare|medical|nurse|it|local) ){0,2}(staffing |recruit\w+ |healthcare |business )?(agenc(y|ies)|firms?|owners?|compan(y|ies)|recruiters|businesses) (who|that|which|looking|in need|needing|interested|to partner|to work with|wanting|ready|struggling)\b/, 'is looking for agencies to sell to'],
  [/\b(here'?s how|here are|\d+ (ways|tips|steps|secrets|strategies|reasons)|let me (show|teach)|learn how|discover how|step.by.step|the secret|proven (system|method|strategy|framework|process)|case study|testimonials?|limited (spots|time|offer)|special offer|discount|free (training|webinar|masterclass|guide|e-?book|audit|consultation|trial|class|strategy call|demo)|book a (call|demo)|link in (the )?(bio|comments?)|comment ["']?\w+["']? (below|and)|sign up|register (now|here|today)|click (here|the link|below)|refer you|our community|join (my|our))\b/, 'reads like an advert'],
  [/\b(we|i) (just )?(got|booked|generated|landed|closed|signed|delivered) (\d+|a|an|another|our client|my client|them|him|her)\b[^.?!]{0,40}\b(for (a|an|our|my|one of)|client|agency)\b/, 'shows off results for a client'],
  [/(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|ai|me)\b|\bbit\.ly|\bwa\.me|\bt\.me|calendly)/, 'carries a link'],
  [/(\$\s?\d[\d,.]*[^$]{0,80}\$\s?\d)|\b(starting (at|from)|only|just|for) \$\s?\d|\$\s?\d[\d,.]*\s?(\/|per|a|each) ?(lead|month|mo|week|meeting|appointment|hour|hr)\b|\bper lead\b|\bprice list\b|\bpackages?\b/, 'lists prices'],
  [/[\u{1F449}\u{2705}\u{1F4E9}\u{1F4DE}\u{1F525}\u{1F680}\u{1F4B0}\u{1F4C8}\u{27A1}\u{1F4F2}\u{1F3AF}]/u, 'uses advert symbols']
];

var FBS_JOBSEEKER = /\b(i am|i'm|im|i m|am|currently) (currently |actively )?(looking|searching|seeking|in search) (for|of) (a |an |any |new |remote |full.?time |part.?time )*(jobs?|work|positions?|roles?|employment|opportunit(y|ies)|gigs?)\b|\blooking for (a job|work|employment)\b|\bseeking (employment|a position|work)\b|\bopen to work\b|\b(need|want) a job\b|\bjob ?seekers?\b|\bmy (resume|cv)\b/;

var FBS_PAYROLE = /\b(appointment sett(er|ers|ing)|lead gen(eration)?|cold (e-?mail\w*|call\w*|outreach)|sdrs?|bdrs?|business development|sales (rep\w*|person|people|closer|help)|telemarket\w+|marketing (agency|company|person|help|expert))\b/;

var FBS_JOBAD = /\b(job (opening|opportunit(y|ies)|alert|vacanc\w+|description|fair)|vacanc(y|ies)|our client (is|are|needs|seeks|has)|exciting opportunit(y|ies)|apply (now|here|today|via|at|below)|send (your|ur) (cv|resume)|(cv|resume)s? to\b|positions? (open|available)|now hiring|hiring (now|immediately)|urgently? (hiring|need(ed)?)|attention (staffing|recruit\w+|agenc\w+|owners|everyone|members|all)|requirements:|qualifications:|responsibilities:|\$\s?\d+[\d.]*\s?(\/|per|an) ?(hr|hour))\b/;
var FBS_HIRING = /\b(we are|we're|i am|i'm|im|is|are|currently) hiring\b/;

var FBS_ADMIN = /\b(weekly wins?|small wins?|win of the week|throwback thursday|\btbt\b|going live|motivation(al)? monday|happy (monday|tuesday|wednesday|thursday|friday|weekend|new year|holidays?|thanksgiving|easter)|welcome (to the group|our new|new members?|everyone)|new members?|group rules|introduce yoursel(f|ves)|drop your|shout.?out|reminder:|admin (post|approved)|live (today|tonight|tomorrow|at \d|in \d|on)|join (us|me) (live|for|on|today|tonight|tomorrow)|webinar|masterclass|workshop|podcast|episode|replay|giveaway|poll:)\b/;

var FBS_WARNING = /\b(be careful|beware|scam(s|med|mer|mers)?|rip.?off|ripped off|stay away|(do not|don't|dont|never) trust|red flags?|buyer beware|warning|heads up|refund(ed|s)?|avoid (this|them|him|her))\b|\bi (hired|paid|used|worked with|signed up with)\b[^.?!]{0,140}\b(not|never|no|nothing|zero|haven't|hasn't|didn't)\b[^.?!]{0,30}\b(received|got|gotten|delivered|one|single|result\w*)\b/;

var FBS_SPLIT = /\bsplit[- ]?(placements?|fees?|deals?|partners?|desk|business|network)\b|\bsplits\b/;

/* No business yet: they want to start one. We sell meetings to agencies that
   exist, so this is not for us. */
var FBS_STARTER = /\bget (a|an|my|our|the|this)?[^.?!]{0,50}\b(agency|business|company|firm|llc) (started|off the ground|up and running|going)\b|\bhelp me (get )?start(ed)?\b|\b(how (do|can|would|should) (i|we|you|one)|how to|want(ing)? to|looking to|about to|plan(ning)? to|hoping to|trying to|interested in|thinking (of|about)|dream of) (start|starting|open|opening|launch|launching)\b|\b(before|when) i (start|open|launch)\b|\bhaven'?t (started|opened|launched)\b|\bnot (started|open|licensed) yet\b/;

/* What they are short of. */
var FBS_WANT = /\b(clients?|contracts?|leads?|meetings?|appointments?|job orders?|customers?|accounts?|new business|facilit(y|ies)|decision makers?)\b/;
var FBS_OUTREACH = /\b(cold[- ]?(e-?mail\w*|call\w*|outreach)|outreach|prospecting|lead gen\w*|appointment sett\w+|business development)\b/;

/* They have a business. */
var FBS_OWNS = /\b(my|our) (own |new |small |little |healthcare |medical |nurse |home ?care |it |temp )*(staffing|recruit\w+|agency|business|company|firm|llc|license|employees|nurses|caregivers|cnas|workers|staff|team|candidates)\b|\bi (own|run|opened|started|launched|have|had|got|ve had|ve got)\b[^.?!]{0,40}\b(agency|business|company|firm|llc|license|employees|nurses|caregivers|cnas|workers|staff|candidates)\b|\bi've (had|got|owned|run)\b[^.?!]{0,40}\b(agency|business|company|firm|llc|license|employees)\b|\b(we are|we're) (a|an) [^.?!]{0,30}(agency|company|firm)\b|\bstepping into\b[^.?!]{0,30}\bstaffing\b|\bas a (new )?(staffing )?(agency|business) owner\b|\b(i|we) (own|run) (a|an|my|our)\b/;

var FBS_STUCK = /\b(no luck|no success|struggl\w+|hard time|tough time|trouble|difficult\w*|can'?t (seem to )?(find|get|land|secure|sign|figure)|cannot (find|get|land|secure|sign)|unable to (find|get|land|secure|sign)|haven'?t (been able|gotten|got|found|landed|had|signed|secured|received)|have not (been able|gotten|got|found|landed|had|signed|secured|received)|not (getting|finding|landing|having) any|no (clients?|contracts?|leads|jobs|work|job orders|business|customers)|zero (clients|contracts|leads)|still (no|don'?t have|do not have|haven'?t|looking for (my|our) first)|doing wrong|point me (in|into|to|towards?) the right direction|going to lose|gonna lose|losing (them|my|money|hope)|(need|want|could use|looking for) (some |any |a little |a |an |a mentor or |a coach or )?(help|advice|guidance|mentor|coach)\b[^.?!]{0,60}\b(clients?|contracts?|leads?)|help me (get|find|land|secure|gain)\b[^.?!]{0,30}\b(clients?|contracts?|leads?)|ready to work)\b/;

/* Short of workers, not of clients: the opposite problem, and not ours. */
var FBS_NOSTAFF = /\b(struggl\w+|trouble|hard time|difficult\w*|can'?t|cannot|unable|no) (\w+ ){0,3}(nurses|cnas|caregivers|workers|candidates|employees|staff|talent|applicants|recruiting|recruit|fill\w*)\b/;
var FBS_NOCLIENTS = /\b(struggl\w+|trouble|hard time|difficult\w*|can'?t|cannot|unable|no|luck) (\w+ ){0,4}(clients?|contracts?|leads?|jobs|work|job orders)\b/;

var FBS_FIRST = /\b(i|i'm|im|i've|ive|i'd|my|me|we|we're|we've|our|us)\b/;

/* Asking who to pay. */
var FBS_PAYVERB = /\b(pay|paying|hire|hiring|outsource|outsourcing)\b/;
var FBS_PAYWHO = /\b(some(one|body)|any(one|body)|a (company|person|agency|service|freelancer|professional|firm|pro)|an (agency|expert)|who|people|companies|agencies|services?)\b/;
var FBS_PAYASK = /\b(can i|i can|could i|i could|should i|do i|to pay|to hire|want|wanting|need|looking|is there|are there|who|where|any(one|body)|recommend\w*|suggest\w*|willing|worth)\b/;
var FBS_ASKFOR = /\b(looking for|look for|need|needs|want|wants|seeking|in search of|searching for|recommend\w*|suggest\w*|refer\w*|know (of )?|any (recommendations?|suggestions?|referrals?)|who (do|does|did|can|should|would) (you|i|we|y'?all)( all| guys)? (use|recommend|suggest|hire|pay|go to|trust)|where (do|can|did) (you|i|we|y'?all)( all| guys)? (find|get|hire))\b/;
var FBS_ROLE = /\b(appointment setters?|lead gen(eration)?( (agenc(y|ies)|compan(y|ies)|services?|person|people|experts?|specialists?|help|firm))?|cold[- ]?(e-?mail(er|ers|ing)?|call(er|ers|ing)?|outreach)( (agenc(y|ies)|compan(y|ies)|services?|person|people|experts?|specialists?|freelancers?|help))?|sdrs?|bdrs?|business development (reps?|person|people|compan(y|ies)|agenc(y|ies)|services?|manager|help)|sales (reps?|person|people|help|closers?)|telemarketers?|marketing (agenc(y|ies)|compan(y|ies)|person|help|experts?))\b/;
var FBS_SOMEONE_TO = /\b(some(one|body)|any(one|body)|a (company|person|agency|service|freelancer|professional|firm)|an agency|people) (to|who can|that can|who could|who will|who|that) (run|runs|do|does|handle|handles|manage|manages|set ?up|sets up|get|gets|find|finds|book|books|bring|brings|help|helps|take over|send|sends|write|writes)\b/;

/* Asking how. */
var FBS_HOWGET = /\bhow (do|did|does|can|could|should|would|are|is|to)\b[^.?!]{0,60}\b(get|gets|gain|find|land|secure|obtain|sign|getting|finding|gaining|landing|securing|win|winning|book|booking|reach|reaching|approach|approaching|pitch|pitching|contact|contacting)\b[^.?!]{0,50}\b(clients?|contracts?|leads?|meetings?|appointments?|customers?|accounts?|facilit(y|ies)|decision makers?|hospitals?|nursing homes?|compan(y|ies))\b/;
var FBS_HOWTIPS = /\b(best way|best ways|any (tips|advice|suggestions|ideas|pointers)|tips|what (works|worked|is working|has worked)|where (do|did|can|should|would) (you|i|we|y'?all)( all| guys)?)\b[^.?!]{0,70}\b(clients?|contracts?|leads?)\b/;
var FBS_SHARED = /^shared (a )?(post|memory|link|reel|video)\b( from\b)?|^(reposted|reshared)\b/;
var FBS_LESSON = /\b(here'?s (the part|what most|what nobody|why most|the (truth|thing|problem|mistake|lesson))|most people (miss|get (this|it) wrong|don'?t (know|realize|realise))|(pro|quick|hot) tip\b|lesson(s)? learned|\bpsa\b|a reminder (that|for)|stop doing|the (biggest|#1|number one) mistake)\b/;
/* A question put to other people, with or without a question mark ("what do
   you put in the subject line"). The word "when" alone, in the middle of a
   lecture, is not one. */
var FBS_ASKING = /\b(what|how|which|where) (do|did|does|would|should|can|could|are|is) (you|y'?all|ya'?ll|yall|u|we|i|every(one|body)|people|others)\b|\b(any(one|body)|some(one|body)) (know|knows|have|has|recommend|tried|use|uses|using)\b/;
var FBS_QUESTION = /\?|\b(how|what|when|where|which|who|should i|does any(one|body)|can (some|any)(one|body)|any (tips|advice|suggestions|ideas))\b/;

/* The text as the judge reads it: cleaned, lower case, plain quotes. */
function fbsLow(text){
  return fbsClean(text).toLowerCase().replace(/[‘’ʼ`]/g, "'").replace(/[“”]/g, '"');
}

function fbsSentences(low){
  return low.match(/[^.?!]+[.?!]*/g) || [];
}

/* A post that opens a sentence with "Ready to…?", "Want more…?", "Need…?"
   and names nobody but the reader is a sales hook, not a question. */
function fbsHook(sentences){
  var i, s;
  for (i = 0; i < sentences.length; i++) {
    s = sentences[i].trim();
    if (/^(ready|want|need|looking|struggling|tired|wish|imagine|what if)\b/.test(s) && /\?\s*$/.test(s)
        && !/\b(i|i'm|my|me|we|our|any(one|body)|some(one|body)|recommend\w*)\b/.test(s)) return true;
    if (/^who (here |else |in here )?(wants|needs|is looking|is ready|would like|is struggling)\b/.test(s)) return true;
  }
  return false;
}

/* One post in, a verdict out: {ok, kind, why}.
   kind is 'pay' (wants to pay somebody to get clients), 'struggling' (has a
   business, cannot find clients) or 'howto' (asks how to get clients or how
   to do cold email). ok is false, and kind '', for everybody else. */
function fbsJudge(post){
  var p = post || {};
  var no = function(why){ return {ok: false, kind: '', why: why}; };
  var yes = function(kind, why){ return {ok: true, kind: kind, why: why}; };
  var low = fbsLow(p.text);
  var letters = low.replace(/[^\p{L}]/gu, '').length;
  if (letters < 25) return no('too short to tell');

  /* mostly hashtags or pictures */
  var tags = low.match(/#[\p{L}\p{N}_]+/gu) || [];
  var words = low.split(' ').filter(function(w){ return /[\p{L}\p{N}]/u.test(w); });
  var plainLetters = low.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/[^\p{L}]/gu, '').length;
  if (tags.length >= 4 || tags.length * 2 >= words.length || plainLetters < 25) return no('mostly hashtags');
  var pics = low.match(/\p{Extended_Pictographic}/gu) || [];
  if (pics.length >= 5 || pics.length * 8 >= letters) return no('mostly emoji');

  var sentences = fbsSentences(low), i, s;

  /* Somebody passing on another person's post is not asking for anything.
     (The first "lead" the live add-on ever saved was exactly this: a cold-email
     consultant re-sharing his own page's post about Google suspensions.) */
  if (FBS_SHARED.test(low)) return no('a shared post, not their own words');
  /* A lesson is the opposite of a request: the writer is the one who knows. */
  if (FBS_LESSON.test(low) && !/\?/.test(low)) return no('teaching, not asking');

  for (i = 0; i < FBS_SELLER.length; i++) {
    if (FBS_SELLER[i][0].test(low)) return no('selling: ' + FBS_SELLER[i][1]);
  }
  if (fbsHook(sentences)) return no('selling: opens with a question aimed at the reader');
  if (FBS_JOBSEEKER.test(low)) return no('looking for a job');
  if (FBS_JOBAD.test(low)) return no('a job advert');
  if (FBS_HIRING.test(low) && !FBS_PAYROLE.test(low)) return no('a job advert');
  if (FBS_ADMIN.test(low)) return no('a group or event post');
  if (FBS_WARNING.test(low)) return no('a warning or review about a vendor');
  if (FBS_SPLIT.test(low)) return no('looking for split-placement partners');
  if (FBS_STARTER.test(low)) return no('has not started a business yet');

  var topic = FBS_WANT.test(low) || FBS_OUTREACH.test(low);

  /* pay: who can I pay or hire for this */
  for (i = 0; i < sentences.length; i++) {
    s = sentences[i];
    if (FBS_PAYVERB.test(s) && FBS_PAYWHO.test(s) && FBS_PAYASK.test(s) && topic && (FBS_WANT.test(s) || FBS_OUTREACH.test(s) || FBS_FIRST.test(s))) {
      return yes('pay', 'Asks who they can pay or hire to get clients.');
    }
    if (FBS_ASKFOR.test(s) && FBS_ROLE.test(s)) {
      return yes('pay', 'Is looking for somebody to do their lead generation or outreach.');
    }
    if (FBS_ASKFOR.test(s) && FBS_SOMEONE_TO.test(s) && (FBS_WANT.test(s) || FBS_OUTREACH.test(s))) {
      return yes('pay', 'Is looking for somebody to get them clients.');
    }
  }

  /* struggling: has a business, cannot find clients */
  if (FBS_FIRST.test(low) && FBS_OWNS.test(low) && FBS_STUCK.test(low) && (topic || /\bno (jobs|work)\b/.test(low))
      && !(FBS_NOSTAFF.test(low) && !FBS_NOCLIENTS.test(low))) {
    return yes('struggling', 'Has a business and says they cannot find clients or contracts.');
  }

  /* howto: asks how others do it */
  if (FBS_HOWGET.test(low) && (/\bhow to\b/.test(low) ? (/\?/.test(low) || FBS_FIRST.test(low) || /\b(any(one|body)|some(one|body)|please|advice)\b/.test(low)) : true)) {
    return yes('howto', 'Asks how to get clients or contracts.');
  }
  if (FBS_HOWTIPS.test(low) && (FBS_FIRST.test(low) || /\?/.test(low))) {
    return yes('howto', 'Asks what works for getting clients.');
  }
  if (/\bcold[- ]?(e-?mail\w*|call\w*|outreach)\b/.test(low) && (/\?/.test(low) || FBS_ASKING.test(low)) && FBS_QUESTION.test(low) && !/\b(i|we) (do|did|run|ran|manage|write|send) (cold|the|all|your)\b[^.?!]{0,30}\bfor (clients|agencies|companies|businesses)\b/.test(low)) {
    return yes('howto', 'Asks how to do cold email or cold outreach.');
  }

  /* struggling: tired of referrals, word of mouth is not enough */
  if (FBS_FIRST.test(low) && FBS_OWNS.test(low) && /\b(tired of|sick of|done with|over) (relying on |depending on )?(referrals?|word of mouth)\b/.test(low)) {
    return yes('struggling', 'Has a business and is tired of relying on referrals.');
  }

  /* howto: "what's working for you guys" with a client/business context */
  if (/\b(what('s| is) working|what works|what are you (guys |all )?(doing|using))\b/.test(low) && FBS_QUESTION.test(low) && topic && FBS_FIRST.test(low)
      && !/\b(i|we) (help|offer|specialize)\b/.test(low)) {
    return yes('howto', 'Asks what is working for others to get clients.');
  }

  /* howto: "how do you scale past [number]" */
  if (/\b(how (do|did|can|to) (you |i |we )?(scale|grow|get) (past|beyond|over|above|from)\b[^.?!]{0,20}\d)/.test(low) && FBS_FIRST.test(low) && FBS_QUESTION.test(low)) {
    return yes('howto', 'Asks how to scale their business.');
  }

  return no('not somebody asking for help with clients');
}

/* ---- the name to greet them by ------------------------------------- */

var FBS_PAGE_WORD = /\b(llc|l\.l\.c|inc|ltd|corp|co|company|agency|agencies|staffing|academy|group|solutions?|recruit\w*|services?|consult\w*|talent|careers?|jobs?|hiring|official|team|media|marketing|global|international|enterprises?|network|partners?|associates|healthcare|health|medical|care|nursing|homecare|workforce|personnel|employment|institute|studio|ventures|holdings|admin|page|community|club|usa|hr)\b/i;

/* "Summer Jones" -> "Summer". '' when the name is a page or a company
   ("Apex Staffing LLC", "RECRUITPRO"), because "Hi Apex," reads as a machine. */
function fbsFirstName(author_name){
  var s = fbsClean(author_name).replace(/\p{Extended_Pictographic}|[\u{FE0F}\u{200D}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 80) return '';
  if (/[0-9@&|/\\_#:+]/.test(s) || FBS_PAGE_WORD.test(s)) return '';
  s = s.replace(/^(dr|mr|mrs|ms|miss|coach|pastor|rev|prof)\b\.?\s+/i, '');
  var words = s.split(' ');
  if (words.length > 4) return '';
  if (words.length === 1 && words[0].length > 1 && words[0] === words[0].toUpperCase() && words[0] !== words[0].toLowerCase()) return '';
  var first = words[0];
  if (!/^[\p{L}][\p{L}'-]*$/u.test(first)) return '';
  if (first.length < 2 || first.length > 20) return '';
  if (first === first.toUpperCase() || first === first.toLowerCase()) {
    first = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  }
  return first;
}

/* ---- the reply ------------------------------------------------------ */

/* What the owner pastes under the post. A person answering in a comment:
   short, no hype, no promise of results, no price. {{first_name|there}} is
   the person's name (or "there"); {this|that} is a choice, so two replies in
   the same group do not read word for word alike. */
function fbsDefaultReplies(){
  return {
    pay: 'Hi {{first_name|there}}, {this is what we do|we do exactly this|this is literally our thing}: we book sales meetings for staffing agencies with companies that need staff. {We handle everything and the first booked call is free — no card, no contract|The first booked call is on us so you can judge it, no strings|We have done this for agencies across the US and your first booked call is free — zero risk}. {Message me if you want to hear how it works|Want me to set that up? Message me|Happy to walk you through it — message me}.',
    struggling: 'Hi {{first_name|there}}, {a lot of good agencies hit this exact wall|plenty of solid agencies get stuck right here|you are not alone in this — it is the most common problem we see} — {great at the work, but finding clients is a different game|you are great at what you do, the client side is just brutal|the fulfillment side is solid but the pipeline is empty}. We book sales meetings for staffing agencies with companies that need staff, and {the first booked call is free so you can judge the quality|your first booked call is on us — see the quality, then decide|your first booked call costs nothing, so you can decide after you see it work}. {Message me if you want to hear more|Want me to set that up? Message me|Happy to explain how it works — message me}.',
    howto: 'Hi {{first_name|there}}, {what actually gets replies|the approach that works best|the method that is working right now} is a short email to the one person who feels the staffing gap — {a director of nursing, an ops manager|the hiring manager, the ops director|somebody who actually feels the pain} — about {their|that} problem, not about you, then {a few polite follow-ups|you follow up a couple of times|a few follow-ups spaced out over two weeks}. We book those sales meetings for staffing agencies, and {the first booked call is free — message me if you want to see how|your first booked call is on us. Message me if you want to try it|your first booked call is free — message me if you want to see it in action}.'
  };
}

/* The same three, for a post that is not about staffing. The built-in replies
   above talk about nurses and staffing gaps, which reads as a pasted advert
   under a post from, say, a web designer. These say plainly who we mostly work
   for and promise nothing about the reader's trade. */
function fbsGeneralReplies(){
  return {
    pay: 'Hi {{first_name|there}}, {this is the kind of work we do|we do exactly this|this is what we specialize in} — we book sales meetings through cold email, mostly for staffing agencies {but we work with other B2B businesses too|and other B2B service businesses}. Tell me what you sell and I will {say honestly|tell you straight|be upfront about} whether we would be a fit. {The first booked call is free either way — no card, no contract|Your first booked call is on us either way, no strings|First booked call is free so you can judge the quality before you spend anything}. {Message me if you are interested|Want me to set that up? Message me|Happy to explain how it works — message me}.',
    struggling: 'Hi {{first_name|there}}, {a lot of good businesses hit this exact wall|this is more common than you would think|we hear this from business owners all the time} — {great at the work, but finding clients is a different game|you are good at what you do, the client side is just brutal|delivering the work is the easy part, filling the pipeline is the hard part}. We book sales meetings through cold email, mostly for staffing agencies {but we work with other B2B businesses too|and other service businesses}. Tell me what you sell and I will {say honestly|tell you straight} if we would be a fit, and {the first booked call is free|your first booked call is on us|your first booked call costs nothing}. {Message me?|Want me to set it up? Message me|Happy to chat — message me}.',
    howto: 'Hi {{first_name|there}}, {what actually gets replies|the approach that works best|the method that is working right now} is a short email to the one decision-maker who feels the problem you solve — about {their|that} problem, not about you — then {a few polite follow-ups|you follow up a couple of times|a few follow-ups over two weeks}. We book those sales meetings, mostly for staffing agencies, and {the first booked call is free — message me if you want to try it|your first booked call is on us. Message me if you want to see how|your first booked call is free — message me if you want to see it work}.'
  };
}

/* Is this post from the staffing world? The post's own words, or the group it sits in. */
var FBS_STAFFING = /\b(staffing|recruit\w*|placements?|temp agency|nurse registry|talent (agency|acquisition)|head ?hunt\w*|job orders?|direct hire|workforce solutions)\b/;
function fbsIsStaffing(text, group_name){
  return FBS_STAFFING.test(fbsLow(text)) || FBS_STAFFING.test(fbsText(group_name).toLowerCase());
}

/* A small repeatable dice: the same seed always gives the same wording. */
function fbsRand(seed){
  var a = (Number(seed) || 1) >>> 0;
  return function(){
    a = (a + 0x6D2B79F5) >>> 0;
    var t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* {a|b|c} choices, nested as deep as you like. Braces with no | inside are
   left as written. */
function fbsSpin(text, rand){
  var out = '', i = 0, n = text.length, ch, depth, end, cuts, j, c, options, from, k;
  while (i < n) {
    ch = text.charAt(i);
    if (ch !== '{') { out += ch; i++; continue; }
    depth = 0; end = -1; cuts = [];
    for (j = i; j < n; j++) {
      c = text.charAt(j);
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { end = j; break; } }
      else if (c === '|' && depth === 1) cuts.push(j);
    }
    if (end < 0) { out += ch; i++; continue; }
    if (!cuts.length) { out += '{' + fbsSpin(text.slice(i + 1, end), rand) + '}'; i = end + 1; continue; }
    options = []; from = i + 1;
    for (k = 0; k < cuts.length; k++) { options.push(text.slice(from, cuts[k])); from = cuts[k] + 1; }
    options.push(text.slice(from, end));
    out += fbsSpin(options[Math.min(options.length - 1, Math.floor(rand() * options.length))], rand);
    i = end + 1;
  }
  return out;
}

/* A template filled in: the same {{name|fallback}} blanks and {a|b} choices
   the hub's other messages use. A blank nobody can fill, with no fallback,
   is dropped along with the space it leaves. Braces never reach the reader. */
function fbsRender(template, values, seed){
  var vals = values || {}, vars = [];
  var src = fbsText(template).replace(/\r\n?/g, '\n').replace(/[\u0001-\u0003]/g, '');
  src = src.replace(/\{\{([^{}]*)\}\}/g, function(_, inner){ vars.push(inner); return '\u0002' + (vars.length - 1) + '\u0003'; });
  src = fbsSpin(src, fbsRand(seed));
  src = src.replace(/\u0002(\d+)\u0003/g, function(_, idx){
    var inner = vars[parseInt(idx, 10)], bar = inner.indexOf('|');
    var name = (bar < 0 ? inner : inner.slice(0, bar)).trim().toLowerCase();
    var value = Object.prototype.hasOwnProperty.call(vals, name) ? fbsText(vals[name]).replace(/[{}|\u0001-\u0003]/g, '').trim() : '';
    if (value) return value;
    var fallback = bar < 0 ? '' : inner.slice(bar + 1).replace(/[{}|]/g, '').trim();
    return fallback || '\u0001';
  });
  src = src.replace(/[ \t]*\u0001[ \t]*([,.!?;:])/g, '$1').replace(/[ \t]*\u0001[ \t]*/g, ' ');
  src = src.replace(/[{}]/g, '').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return src.trim();
}

/* Never longer than `max`: cut at the end of a sentence when there is one. */
function fbsClip(text, max){
  var s = fbsText(text);
  if (s.length <= max) return s;
  var cut = s.slice(0, max);
  var stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '), cut.lastIndexOf('\n'));
  if (stop >= max * 0.5) return cut.slice(0, stop + 1).trim();
  var space = cut.lastIndexOf(' ');
  return (space >= max * 0.5 ? cut.slice(0, space) : cut).trim();
}

/* The finished reply for one person. `templates` is the owner's own wording
   by kind; one that is missing or blank falls back to the built-in. `seed`
   picks the wording, so tests (and one person) always get the same one.
   `general` true = the post is not about staffing: use the built-in wording
   that does not talk about nurses (the owner's own wording still wins). */
function fbsReply(kind, author_name, templates, seed, general){
  var defaults = general === true ? fbsGeneralReplies() : fbsDefaultReplies();
  if (!Object.prototype.hasOwnProperty.call(defaults, kind)) return '';
  var own = templates && typeof templates === 'object' ? fbsText(templates[kind]).trim() : '';
  var values = {first_name: fbsFirstName(author_name)};
  var n = seed == null ? fbsHash(fbsText(author_name) + '|' + kind) : seed;
  var out = own ? fbsRender(own, values, n) : '';
  if (!out) out = fbsRender(defaults[kind], values, n);
  return fbsClip(out, 600);
}

/* ---- a whole scan --------------------------------------------------- */

/* Every post judged. Back come the ones worth telling the owner about: each
   once, and none whose key is in `seenKeys` (an array or a Set of keys
   already reported). `templates` is optional: the owner's own reply texts. */
function fbsPick(posts, seenKeys, templates){
  var out = [], seen = {}, i, p, v, key, text;
  var has = function(k){
    if (!seenKeys) return false;
    if (typeof seenKeys.has === 'function') return seenKeys.has(k);
    if (typeof seenKeys.indexOf === 'function') return seenKeys.indexOf(k) >= 0;
    return false;
  };
  for (i = 0; i < (posts || []).length; i++) {
    p = posts[i];
    if (!p || typeof p !== 'object') continue;
    v = fbsJudge(p);
    if (!v.ok) continue;
    key = fbsKey(p);
    if (seen[key] || has(key)) continue;
    seen[key] = true;
    text = fbsClean(p.text).slice(0, 1500);
    out.push({
      key: key, kind: v.kind, why: v.why, text: text,
      group_id: fbsText(p.group_id).trim().slice(0, 64),
      group_name: fbsClean(p.group_name).slice(0, 120),
      author_id: fbsText(p.author_id).trim().slice(0, 64),
      author_name: fbsClean(p.author_name).slice(0, 120),
      reply: fbsReply(v.kind, p.author_name, templates, fbsHash(key), !fbsIsStaffing(p.text, p.group_name))
    });
  }
  return out;
}

/* ---- is the copy that is running sane? ------------------------------ */

/* A fixed table of posts and what the judge must say about each. The add-on
   runs this when it starts: if its copy of this file answers wrongly, it does
   not scan. {ok, failed: [what went wrong, in words]}. */
function fbsSelfTest(){
  var cases = [
    ['pay', 'Is there someone I can pay to get healthcare staffing contracts for me ? Update: I am looking for clients.'],
    ['pay', 'Looking for someone to run my cold email for my staffing agency. Any recommendations?'],
    ['pay', 'I need an appointment setter for my agency, who do you all use?'],
    ['struggling', 'I\'ve had my staffing agency license a little over a year and I\'ve had no luck. I\'ve done the cold calling, email, physically going to numerous healthcare facilities. I don\'t know what I\'ve been doing wrong'],
    ['struggling', 'I\'m looking for a mentor or coach to help me get client or lead for my new staffing agency anyone willing to help please feel free to message me.'],
    ['struggling', 'How do you get contracts as a staffing agency. I got employees but no jobs.'],
    ['howto', 'So when y\'all send cold emails what do you put in the subject line'],
    ['howto', 'How do you all gain contracts? Asking for real answers please.'],
    ['', 'Hi Members - I am looking for work. Is there any staffing agency looking for an offshore sourcing partner? 5 years'],
    ['', 'Attention Staffing Agencies! Exciting Opportunity in New York: Our client is searching for a rel…'],
    ['', 'Going LIVE Today at 6PM EST! Ready to land high-paying staffing clients using a blend of human talent + AI solutions?'],
    ['', 'Time for weekly wins. What was your small win this week?'],
    ['', 'Hey Team: I typically onboard new recruiting firms to do split placements with…'],
    ['', 'Please be careful who you all work with. I hired Dr. X with Client Accelerator for almost 6 weeks and I have not received one contract.'],
    ['', 'I help staffing agencies get clients. DM me for details and I will get you leads this month.'],
    ['', 'I am in need of a mentor to help me get a Health Care Staffing Agency started'],
    ['', 'What do you do for clients? I want to refer you to our community'],
    ['', 'Need clients?']
  ];
  var failed = [], i, v, r, k, kinds = ['pay', 'struggling', 'howto'];
  for (i = 0; i < cases.length; i++) {
    v = fbsJudge({text: cases[i][1], group_name: 'Staffing Agency Owners', author_name: 'Summer Jones'});
    if (v.kind !== cases[i][0] || v.ok !== (cases[i][0] !== '')) failed.push('post ' + (i + 1) + ' read as "' + (v.kind || 'no') + '", expected "' + (cases[i][0] || 'no') + '"');
  }
  if (fbsClean('Facebook Facebook Facebook S s p o n t d r o e 4 f l p c 2 3 I need clients​ for my agency… See more 12 comments') !== 'I need clients for my agency') failed.push('cleaning');
  if (fbsKey({group_id: '1', author_id: '2', text: 'I need clients for my agency'}) !== fbsKey({group_id: '1', author_id: '2', text: 'I need CLIENTS for my agency… See more'})) failed.push('the key changes when the same post is seen twice');
  if (fbsKey({group_id: '1', author_id: '2', text: 'I need clients for my agency'}) === fbsKey({group_id: '1', author_id: '3', text: 'I need clients for my agency'})) failed.push('two authors share a key');
  if (fbsFirstName('Summer Jones') !== 'Summer' || fbsFirstName('Apex Staffing LLC') !== '' || fbsFirstName('RECRUITPRO') !== '') failed.push('first names');
  for (k = 0; k < kinds.length; k++) {
    r = fbsReply(kinds[k], 'Summer Jones', null, 7);
    if (r.indexOf('Hi Summer, ') !== 0 || /[{}|]/.test(r) || r.length > 600 || r.length < 80) failed.push('the ' + kinds[k] + ' reply');
    if (fbsReply(kinds[k], 'Apex Staffing LLC', null, 7).indexOf('Hi there, ') !== 0) failed.push('the ' + kinds[k] + ' reply to a page');
  }
  r = fbsPick([
    {group_id: '1', author_id: '2', author_name: 'Summer Jones', group_name: 'Owners', text: cases[0][1]},
    {group_id: '1', author_id: '2', author_name: 'Summer Jones', group_name: 'Owners', text: cases[0][1] + ' See more'},
    {group_id: '1', author_id: '9', author_name: 'Lead Co', group_name: 'Owners', text: cases[14][1]}
  ], []);
  if (r.length !== 1 || r[0].kind !== 'pay') failed.push('a batch: one alert for one post');
  else if (fbsPick([{group_id: '1', author_id: '2', text: cases[0][1]}], [r[0].key]).length !== 0) failed.push('a post already reported is reported again');
  return {ok: failed.length === 0, failed: failed};
}
