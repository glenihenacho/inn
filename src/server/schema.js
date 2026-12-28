import { tx } from './db.js';
import { goLive } from './golive.js';

const V1 = `
create table if not exists users (
  id text primary key,
  email text unique,
  password_hash text,
  display_name text not null,
  role text check (role in ('collector','collected')),
  seen_alerts_at timestamptz,
  balance_cents bigint not null default 0 check (balance_cents >= 0),
  is_sample boolean not null default false,
  banned_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists sessions (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists sessions_user_idx on sessions(user_id);

create table if not exists profiles (
  user_id text primary key references users(id) on delete cascade,
  name text not null,
  age int not null check (age between 18 and 99),
  city text not null,
  bio text not null default '',
  interests text[] not null default '{}',
  premium_price int not null check (premium_price between 1 and 500),
  msg_price int not null default 0 check (msg_price between 0 and 500),
  custom_on boolean not null default false,
  custom_price int not null default 25 check (custom_price between 1 and 1000),
  available_since timestamptz,
  available_until timestamptz,
  pos_x real not null default 0.5,
  pos_y real not null default 0.3,
  hidden_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists profiles_updated_idx on profiles(updated_at desc);

create table if not exists purchases (
  id text primary key,
  buyer_id text references users(id) on delete set null,
  seller_id text references users(id) on delete set null,
  kind text not null check (kind in ('premium','msg','custom')),
  amount_cents int not null check (amount_cents > 0),
  note text not null default '',
  media_type text not null default 'photo' check (media_type in ('photo','video')),
  created_at timestamptz not null default now()
);
create unique index if not exists purchases_once_idx on purchases(buyer_id, seller_id, kind) where kind <> 'custom';
create index if not exists purchases_seller_idx on purchases(seller_id, created_at desc);
create index if not exists purchases_buyer_idx on purchases(buyer_id, created_at desc);

create table if not exists deliveries (
  purchase_id text primary key references purchases(id) on delete cascade,
  seller_id text references users(id) on delete set null,
  buyer_id text references users(id) on delete set null,
  note text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists deliveries_buyer_idx on deliveries(buyer_id);
create index if not exists deliveries_seller_idx on deliveries(seller_id);

create table if not exists media (
  id text primary key,
  owner_id text not null references users(id) on delete cascade,
  kind text not null check (kind in ('image','video','art')),
  pathname text unique,
  url text,
  content_type text,
  size_bytes bigint,
  seed int not null default 0,
  caption text not null default '',
  tier text not null default 'public' check (tier in ('public','premium')),
  placement text not null default 'pending' check (placement in ('pending','profile','delivery')),
  position int not null default 0,
  delivery_id text references deliveries(purchase_id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists media_owner_idx on media(owner_id, placement, position);
create index if not exists media_delivery_idx on media(delivery_id);

create table if not exists collects (
  collector_id text not null references users(id) on delete cascade,
  profile_id text not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (collector_id, profile_id)
);
create index if not exists collects_profile_idx on collects(profile_id);

create table if not exists likes (
  liker_id text not null references users(id) on delete cascade,
  profile_id text not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (liker_id, profile_id)
);
create index if not exists likes_profile_idx on likes(profile_id);

create table if not exists messages (
  id bigserial primary key,
  sender_id text not null references users(id) on delete cascade,
  recipient_id text not null references users(id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists messages_sender_idx on messages(sender_id, id desc);
create index if not exists messages_recipient_idx on messages(recipient_id, id desc);

create table if not exists thread_reads (
  user_id text not null references users(id) on delete cascade,
  other_id text not null references users(id) on delete cascade,
  read_at timestamptz not null,
  primary key (user_id, other_id)
);

create table if not exists wallet_tx (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  kind text not null check (kind in ('topup','payout')),
  amount_cents bigint not null check (amount_cents > 0),
  created_at timestamptz not null default now()
);
create index if not exists wallet_tx_user_idx on wallet_tx(user_id, created_at desc);

create table if not exists blocks (
  blocker_id text not null references users(id) on delete cascade,
  blocked_id text not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id)
);
create index if not exists blocks_blocked_idx on blocks(blocked_id);

create table if not exists reports (
  id text primary key,
  reporter_id text references users(id) on delete set null,
  target_id text not null references users(id) on delete cascade,
  reason text not null,
  details text not null default '',
  status text not null default 'open' check (status in ('open','dismissed','actioned')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists reports_status_idx on reports(status, created_at desc);

create table if not exists rate_limits (
  key text primary key,
  window_start timestamptz not null,
  count int not null
);
`;

const DAY = 86400e3;

// The six sample profiles from the prototype. Prices here are in the V1 unit (whole dollars); V3 and V5 convert them to cents. Their pictures are drawn landscapes (seeded art).
const SAMPLES = [
  { id: 'sample-maya', name: 'Maya', age: 27, city: 'Lisbon', bio: 'Film photographer chasing late light along the river. Usually out with a camera after six.', interests: ['Photography', 'Coffee', 'Live music'], premium: 8, msg: 0, customOn: true, custom: 25, available: true, pos: [0.22, 0.24], media: [[6, 'public'], [1, 'public'], [5, 'premium'], [12, 'premium']], updatedAgo: 0.1 },
  { id: 'sample-ines', name: 'Ines', age: 24, city: 'Barcelona', bio: 'Dancer. Rooftops, sea swims and very long dinners.', interests: ['Dance', 'Swimming', 'Travel'], premium: 10, msg: 0, customOn: true, custom: 30, available: true, pos: [0.68, 0.46], media: [[7, 'public'], [11, 'public'], [15, 'premium'], [25, 'premium']], updatedAgo: 0.2 },
  { id: 'sample-ama', name: 'Ama', age: 26, city: 'Accra', bio: 'Runs a tiny bookshop and a much bigger running club.', interests: ['Books', 'Running', 'Markets'], premium: 9, msg: 0, customOn: false, custom: 25, available: true, pos: [0.15, 0.4], media: [[3, 'public'], [14, 'public'], [17, 'public'], [20, 'premium']], updatedAgo: 0.3 },
  { id: 'sample-kenji', name: 'Kenji', age: 29, city: 'Osaka', bio: 'Architect who sketches every bar he walks into.', interests: ['Design', 'Jazz', 'Sketching'], premium: 6, msg: 3, customOn: true, custom: 20, available: false, pos: [0.3, 0.5], media: [[10, 'public'], [16, 'public'], [9, 'premium']], updatedAgo: 1 },
  { id: 'sample-theo', name: 'Theo', age: 31, city: 'Mexico City', bio: 'Chef on weekdays, record digger on weekends. Will cook for good company.', interests: ['Food', 'Vinyl', 'Cycling'], premium: 12, msg: 5, customOn: false, custom: 25, available: false, pos: [0.74, 0.18], media: [[2, 'public'], [4, 'public'], [8, 'premium']], updatedAgo: 2 },
  { id: 'sample-luca', name: 'Luca', age: 33, city: 'Milan', bio: 'Cyclist, espresso purist, terrible at karaoke.', interests: ['Cycling', 'Coffee', 'Karaoke'], premium: 7, msg: 4, customOn: true, custom: 15, available: false, pos: [0.82, 0.33], media: [[22, 'public'], [18, 'public'], [13, 'premium']], updatedAgo: 3 },
];

async function seedSamples(c) {
  const now = Date.now();
  for (const s of SAMPLES) {
    const created = new Date(now - 7 * DAY);
    const updated = new Date(now - s.updatedAgo * DAY);
    await c.query(
      `insert into users (id, display_name, is_sample, role, created_at) values ($1, $2, true, 'collected', $3)
       on conflict (id) do nothing`,
      [s.id, s.name, created]
    );
    await c.query(
      `insert into profiles (user_id, name, age, city, bio, interests, premium_price, msg_price, custom_on, custom_price,
         available_since, available_until, pos_x, pos_y, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       on conflict (user_id) do nothing`,
      [
        s.id, s.name, s.age, s.city, s.bio, s.interests, s.premium, s.msg, s.customOn, s.custom,
        s.available ? new Date(now) : null,
        s.available ? new Date('2100-01-01T00:00:00Z') : null,
        s.pos[0], s.pos[1], created, updated,
      ]
    );
    for (let i = 0; i < s.media.length; i++) {
      const [seed, tier] = s.media[i];
      await c.query(
        `insert into media (id, owner_id, kind, seed, tier, placement, position, created_at)
         values ($1, $2, 'art', $3, $4, 'profile', $5, $6) on conflict (id) do nothing`,
        [`${s.id}-m${i}`, s.id, seed, tier, i, new Date(now - (6 - i) * DAY)]
      );
    }
  }
}

const V2 = `
create table if not exists login_codes (
  email text primary key,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts int not null default 0,
  created_at timestamptz not null default now()
);
`;

// V3: the currency becomes bitcoin. Every amount is now whole satoshis (1 BTC = 100,000,000 sats).
// Existing demo amounts are converted at a fixed $1 = 1,000 sats, so prices keep their proportions:
// whole-dollar prices x1,000; cent amounts x10. Postgres names inline checks <table>_<column>_check.
const V3 = `
alter table users drop constraint if exists users_balance_cents_check;
alter table users rename column balance_cents to balance_sats;
update users set balance_sats = balance_sats * 10;
alter table users add constraint users_balance_sats_check check (balance_sats >= 0);

alter table profiles drop constraint if exists profiles_premium_price_check;
alter table profiles drop constraint if exists profiles_msg_price_check;
alter table profiles drop constraint if exists profiles_custom_price_check;
update profiles set premium_price = premium_price * 1000, msg_price = msg_price * 1000, custom_price = custom_price * 1000;
alter table profiles alter column custom_price set default 25000;
alter table profiles add constraint profiles_premium_sats_check check (premium_price between 1000 and 500000);
alter table profiles add constraint profiles_msg_sats_check check (msg_price = 0 or msg_price between 1000 and 500000);
alter table profiles add constraint profiles_custom_sats_check check (custom_price between 1000 and 1000000);

alter table purchases drop constraint if exists purchases_amount_cents_check;
alter table purchases rename column amount_cents to amount_sats;
update purchases set amount_sats = amount_sats * 10;
alter table purchases add constraint purchases_amount_sats_check check (amount_sats > 0);

alter table wallet_tx drop constraint if exists wallet_tx_amount_cents_check;
alter table wallet_tx rename column amount_cents to amount_sats;
update wallet_tx set amount_sats = amount_sats * 10;
alter table wallet_tx add constraint wallet_tx_amount_sats_check check (amount_sats > 0);
`;

// V4: subscriptions. Premium posts become a monthly subscription to each creator, and the Available toggle
// needs a paid premium account (see src/server/subscriptions.js). Premium charges repeat, so only paid
// messaging stays one-per-pair. Existing one-time premium unlocks become a month of access that doesn't renew.
const V4 = `
create table if not exists subscriptions (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  kind text not null check (kind in ('plan','premium')),
  creator_id text references users(id) on delete cascade,
  period text not null check (period in ('week','month')),
  price_sats bigint not null check (price_sats > 0),
  usd_cents int,
  auto_renew boolean not null default true,
  current_period_end timestamptz not null,
  ended_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((kind = 'plan') = (creator_id is null))
);
create unique index if not exists subscriptions_one_idx on subscriptions (user_id, kind, coalesce(creator_id, ''));
create index if not exists subscriptions_due_idx on subscriptions (current_period_end) where auto_renew;
create index if not exists subscriptions_creator_idx on subscriptions (creator_id, current_period_end) where creator_id is not null;

alter table purchases add column if not exists renewal boolean not null default false;
drop index if exists purchases_once_idx;
create unique index if not exists purchases_msg_once_idx on purchases (buyer_id, seller_id) where kind = 'msg';

alter table wallet_tx drop constraint if exists wallet_tx_kind_check;
alter table wallet_tx add constraint wallet_tx_kind_check check (kind in ('topup','payout','plan'));
alter table wallet_tx add column if not exists note text not null default '';
alter table wallet_tx add column if not exists usd_cents int;

insert into subscriptions (id, user_id, kind, creator_id, period, price_sats, auto_renew, current_period_end, ended_reason)
select 'sub_' || md5(buyer_id || ':' || seller_id), buyer_id, 'premium', seller_id, 'month', max(amount_sats), false,
       now() + interval '1 month', 'converted'
  from purchases where kind = 'premium' and buyer_id is not null and seller_id is not null
 group by buyer_id, seller_id
on conflict do nothing;
`;

// V5: prices are set in US dollars again (whole cents) and paid in bitcoin at the live rate. Prices go back
// through V3's fixed $1 = 1,000 sats, so the original dollar prices return (sats / 10 = cents), kept in range.
// Purchases and premium subscriptions record the dollar price they were made at; a premium renewal compares
// the creator's current dollar price with it. Wallet entries made before V5 have no dollar value.
// It also adds named extra locations, where a person shows on the map (with their city) while Available.
const V5 = `
alter table profiles drop constraint if exists profiles_premium_sats_check;
alter table profiles drop constraint if exists profiles_msg_sats_check;
alter table profiles drop constraint if exists profiles_custom_sats_check;
update profiles set
  premium_price = least(50000, greatest(100, round(premium_price / 10.0)))::int,
  msg_price = case when msg_price = 0 then 0 else least(50000, greatest(100, round(msg_price / 10.0)))::int end,
  custom_price = least(100000, greatest(100, round(custom_price / 10.0)))::int;
alter table profiles alter column custom_price set default 2500;
alter table profiles add constraint profiles_premium_usd_check check (premium_price between 100 and 50000);
alter table profiles add constraint profiles_msg_usd_check check (msg_price = 0 or msg_price between 100 and 50000);
alter table profiles add constraint profiles_custom_usd_check check (custom_price between 100 and 100000);

alter table purchases add column if not exists usd_cents int;
update purchases set usd_cents = greatest(1, round(amount_sats / 10.0))::int where usd_cents is null;
update subscriptions set usd_cents = greatest(1, round(price_sats / 10.0))::int where kind = 'premium' and usd_cents is null;

create table if not exists profile_locations (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  name text not null,
  pos_x real not null,
  pos_y real not null,
  created_at timestamptz not null default now()
);
create index if not exists profile_locations_user_idx on profile_locations (user_id, created_at);
create unique index if not exists profile_locations_name_idx on profile_locations (user_id, lower(name));
`;

// V6: a profile's media splits three ways.
//  - avatar:     one profile photo (profiles.avatar_id -> a media row placed 'avatar').
//  - background: the full-screen photos and videos shown in the feed and on the profile cover (placement
//                'profile'). Always public.
//  - posts:      text with up to 4 photos or videos each (media placed 'post' with post_id), public or premium.
// Existing premium profile media each become a premium post, keeping their caption as the text and their date.
const V6 = `
create table if not exists posts (
  id text primary key,
  owner_id text not null references users(id) on delete cascade,
  body text not null default '',
  tier text not null default 'public' check (tier in ('public','premium')),
  created_at timestamptz not null default now()
);
create index if not exists posts_owner_idx on posts (owner_id, created_at desc);
alter table media add column if not exists post_id text references posts(id) on delete cascade;
create index if not exists media_post_idx on media (post_id, position);
alter table media drop constraint if exists media_placement_check;
alter table media add constraint media_placement_check check (placement in ('pending','profile','avatar','post','delivery'));
alter table profiles add column if not exists avatar_id text references media(id) on delete set null;

insert into posts (id, owner_id, body, tier, created_at)
  select 'po_' || id, owner_id, caption, 'premium', created_at from media where placement = 'profile' and tier = 'premium'
  on conflict (id) do nothing;
update media set placement = 'post', post_id = 'po_' || id, position = 0 where placement = 'profile' and tier = 'premium';
update media set tier = 'public' where placement = 'profile';
`;

// Sample profiles get a drawn avatar and a few posts, and their (now premium-post) extras get some text.
const SAMPLE_POSTS = {
  'sample-maya': { avatar: 30, posts: [['Golden hour on the river again. Same spot every evening, never the same light twice.', [26], 0.5], ['Developing three rolls tonight. Fingers crossed for no light leaks.', [], 2]], premium: ['The outtakes I never post anywhere else.', 'Contact sheet from Sunday. Pick a favourite?'] },
  'sample-ines': { avatar: 31, posts: [['Rooftop rehearsal at sunset. My knees disagree with the choreography.', [27, 28], 0.4], ['Sea swim at 7am. Cold, worth it.', [], 3]], premium: ['Backstage, before the lights go up.', 'A full run of the new piece.'] },
  'sample-ama': { avatar: 32, posts: [['A new shelf of first editions just arrived. Come early on Saturday.', [29], 0.6], ['Running club does 10K on Sunday. All paces welcome, coffee after.', [], 1.5]], premium: ['My reading list for the month, with notes.'] },
  'sample-kenji': { avatar: 33, posts: [['Tonight’s bar sketch. The bartender asked for a copy.', [34], 1]], premium: ['The full sketchbook from this month.'] },
  'sample-theo': { avatar: 35, posts: [['Found a first pressing at the flea market for the price of a coffee.', [36, 37, 38], 2.2]], premium: ['Recipe card: my mole, start to finish.'] },
  'sample-luca': { avatar: 39, posts: [['120 km before lunch. Espresso count: four.', [40], 3.1]], premium: ['Route maps from the Dolomites trip.'] },
};

async function seedV6(c) {
  const now = Date.now();
  for (const [uid, s] of Object.entries(SAMPLE_POSTS)) {
    const has = await c.query('select 1 from profiles where user_id = $1', [uid]);
    if (!has.rows.length) continue;
    const av = `${uid}-av`;
    await c.query(
      `insert into media (id, owner_id, kind, seed, tier, placement, position) values ($1, $2, 'art', $3, 'public', 'avatar', 0)
       on conflict (id) do nothing`,
      [av, uid, s.avatar]
    );
    await c.query('update profiles set avatar_id = $2 where user_id = $1 and avatar_id is null', [uid, av]);
    for (let i = 0; i < s.posts.length; i++) {
      const [body, seeds, ago] = s.posts[i];
      const pid = `po_${uid}-p${i}`;
      const at = new Date(now - ago * DAY);
      const ins = await c.query(
        `insert into posts (id, owner_id, body, tier, created_at) values ($1, $2, $3, 'public', $4) on conflict (id) do nothing returning id`,
        [pid, uid, body, at]
      );
      if (!ins.rows.length) continue;
      for (let j = 0; j < seeds.length; j++) {
        await c.query(
          `insert into media (id, owner_id, kind, seed, tier, placement, post_id, position, created_at)
           values ($1, $2, 'art', $3, 'public', 'post', $4, $5, $6) on conflict (id) do nothing`,
          [`${uid}-p${i}m${j}`, uid, seeds[j], pid, j, at]
        );
      }
    }
    const prem = await c.query(`select id from posts where owner_id = $1 and tier = 'premium' and body = '' order by created_at, id`, [uid]);
    for (let i = 0; i < prem.rows.length && i < s.premium.length; i++) {
      await c.query('update posts set body = $2 where id = $1', [prem.rows[i].id, s.premium[i]]);
    }
  }
}

// V7: Stripe. Card payments have a dollar amount and no bitcoin amount, so amounts in sats become optional.
// The three new tables keep plain ids instead of foreign keys: refunds, disputes and payouts can arrive after
// an account is deleted.
const V7 = `
alter table purchases alter column amount_sats drop not null;
alter table purchases add column if not exists refunded_at timestamptz;
drop index if exists purchases_msg_once_idx;
create unique index if not exists purchases_msg_once_idx on purchases (buyer_id, seller_id) where kind = 'msg' and refunded_at is null;
alter table wallet_tx alter column amount_sats drop not null;
alter table subscriptions alter column price_sats drop not null;

create table if not exists stripe_users (
  user_id text primary key,
  customer_id text unique,
  payment_method text,
  account_id text unique,
  ready boolean not null default false,
  payouts_ready boolean not null default false,
  fields jsonb not null default '[]',
  updated_at timestamptz not null default now()
);

create table if not exists payments (
  id text primary key,
  user_id text not null,
  seller_id text,
  kind text not null check (kind in ('premium','msg','custom','plan')),
  period text,
  note text not null default '',
  media_type text not null default 'photo',
  amount_cents int not null check (amount_cents > 0),
  seller_cents int not null default 0,
  lost_cents int not null default 0,
  disputed boolean not null default false,
  status text not null default 'pending' check (status in ('pending','failed','paid')),
  error text,
  renewal_key text unique,
  payment_intent text unique,
  charge_id text,
  purchase_id text,
  delivered_at timestamptz,
  refund_due boolean not null default false,
  transfer_cents int,
  transfer_id text,
  reversed_cents int not null default 0,
  reversal_tries int not null default 0,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index if not exists payments_seller_idx on payments (seller_id) where status = 'paid';
create index if not exists payments_user_idx on payments (user_id, created_at desc);

create index if not exists payments_refund_due_idx on payments (id) where refund_due;
create index if not exists payments_purchase_idx on payments (purchase_id);

create table if not exists payouts (
  id text primary key,
  user_id text not null,
  account_id text not null,
  week date not null,
  amount_cents int not null check (amount_cents > 0),
  payout_id text unique,
  status text not null default 'pending',
  failure text,
  created_at timestamptz not null default now(),
  unique (account_id, week)
);

create table if not exists stripe_events (
  id text primary key,
  type text not null,
  object_id text,
  account_id text,
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create index if not exists stripe_events_open_idx on stripe_events (created_at) where done_at is null;
`;

// V8: what the app shows of a saved card: brand, last four digits and expiry.
const V8 = `alter table stripe_users add column if not exists card jsonb`;

const MIGRATIONS = [
  { v: 1, sql: V1, seed: seedSamples },
  { v: 2, sql: V2 },
  { v: 3, sql: V3 },
  { v: 4, sql: V4 },
  { v: 5, sql: V5 },
  { v: 6, sql: V6, seed: seedV6 },
  { v: 7, sql: V7 },
  { v: 8, sql: V8 },
];
const LATEST = MIGRATIONS[MIGRATIONS.length - 1].v;

let ready = null;

/** Creates or upgrades the schema once per server instance. Safe to call concurrently. */
export function ensureSchema() {
  if (!ready) {
    ready = migrate().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

async function migrate() {
  await tx(async (c) => {
    await c.query('select pg_advisory_xact_lock(730114)');
    await upgrade(c);
    await goLive(c);
  });
}

async function upgrade(c) {
  await c.query('create table if not exists app_meta (key text primary key, value text not null)');
  const r = await c.query(`select value from app_meta where key = 'schema_version'`);
  let v = r.rows.length ? parseInt(r.rows[0].value, 10) || 0 : 0;
  if (v >= LATEST) return;
  for (const m of MIGRATIONS) {
    if (m.v <= v) continue;
    await c.query(m.sql);
    if (m.seed) await m.seed(c);
    v = m.v;
  }
  await c.query(
    `insert into app_meta (key, value) values ('schema_version', $1)
     on conflict (key) do update set value = excluded.value`,
    [String(v)]
  );
}
