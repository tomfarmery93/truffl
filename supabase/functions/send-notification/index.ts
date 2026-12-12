// TRU-118: transactional email sending pipeline.
// DB triggers (pg_net) POST an event here; this function resolves the recipients/data,
// renders the branded HTML, and sends via Resend. Called server-to-server only, so it
// authenticates with a shared secret header (verify_jwt is disabled for this function).
//
// Required function secrets (Supabase → Edge Functions → Secrets):
//   RESEND_API_KEY     - Resend API key
//   WEBHOOK_SECRET     - shared secret the triggers send as x-webhook-secret
//   (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected automatically)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { timingSafeEqual } from '../_shared/secret.ts';
import { colors, fontBody, fontHeading } from '../_shared/email-theme.ts';
import { htmlToText } from '../_shared/email-text.ts';

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const WEBHOOK_SECRET = Deno.env.get('WEBHOOK_SECRET')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// TRU-120: extra addresses the QA sweep may send to, beyond site admins.
// Comma-separated; unset in normal operation.
const QA_EMAIL_ALLOWLIST = Deno.env.get('QA_EMAIL_ALLOWLIST') ?? '';

const FROM = 'Truffl Pets <notifications@trufflpets.com>';
const REPLY_TO = 'support@trufflpets.com'; // TRU-114 forwarding
const SITE = 'https://trufflpets.com';

const sb = createClient(SUPABASE_URL, SERVICE_ROLE);

const SERVICE_LABELS: Record<string, string> = {
  dog_walking: 'Dog walking', dog_boarding: 'Dog boarding', dog_sitting: 'Dog sitting',
  dog_daycare: 'Dog daycare', drop_in: 'Drop-in visit', pet_sitting: 'Pet sitting',
};
// Shorter forms for the reminder subjects, where "Dog walking" reads stiffly (D3, #164).
const SERVICE_WORD: Record<string, string> = {
  dog_walking: 'walk', dog_boarding: 'stay', dog_sitting: 'visit',
  dog_daycare: 'daycare', drop_in: 'visit', pet_sitting: 'visit',
};

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

function fmtWhen(iso: string | null, mins?: number | null): string {
  if (!iso) return 'To be arranged';
  try {
    const d = new Date(iso);
    const base = d.toLocaleString('en-AU', {
      weekday: 'short', day: 'numeric', month: 'short',
      hour: 'numeric', minute: '2-digit', timeZone: 'Australia/Sydney',
    });
    return mins ? `${base} · ${mins} min` : base;
  } catch { return iso; }
}

// ── Branded layout (Deno port of TrufflEmailLayout; keep visually in sync) ──
// Tokens come from _shared/email-theme.ts, which CI keeps identical to
// emails/lib/theme.ts — see that file's header (TRU-120).
function layout(opts: { preview: string; heading: string; body: string; cta?: { label: string; href: string }; footnote?: string }): string {
  const C = colors;
  const headingFont = fontHeading;
  const bodyFont = fontBody;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 0;background:${C.cream};font-family:${bodyFont};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(opts.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;padding:0 16px;">
  <tr><td style="text-align:center;padding:8px 0 20px;">
    <a href="${SITE}" style="text-decoration:none;">
      <span style="font-family:${headingFont};font-style:italic;font-size:30px;color:${C.brown};letter-spacing:-0.5px;vertical-align:middle;">truffl</span>
      <span style="font-size:11px;font-weight:600;letter-spacing:4px;color:${C.textLight};margin-left:8px;vertical-align:middle;">PETS</span>
    </a>
  </td></tr>
  <tr><td style="background:${C.white};border:1px solid ${C.border};border-radius:16px;padding:32px 28px;">
    <h1 style="font-family:${headingFont};font-weight:500;font-size:26px;line-height:1.2;color:${C.brown};margin:0 0 14px;">${opts.heading}</h1>
    ${opts.body}
  </td></tr>
  ${opts.cta ? `<tr><td style="text-align:center;padding:24px 0 4px;">
    <a href="${esc(opts.cta.href)}" style="background:${C.terracotta};color:${C.white};font-size:15px;font-weight:500;text-decoration:none;padding:14px 32px;border-radius:999px;display:inline-block;">${esc(opts.cta.label)}</a>
  </td></tr>` : ''}
  ${opts.footnote ? `<tr><td style="text-align:center;font-size:13px;line-height:1.6;color:${C.textMid};padding:18px 8px 0;">${esc(opts.footnote)}</td></tr>` : ''}
  <tr><td style="padding:18px 0;"><hr style="border:none;border-top:1px solid ${C.border};margin:0;"></td></tr>
  <tr><td style="text-align:center;">
    <p style="font-size:13px;color:${C.textMid};margin:0 0 6px;"><a href="${SITE}" style="color:${C.terracottaDark};text-decoration:none;">Truffl Pets</a> · Sydney's trusted pet care</p>
    <p style="font-size:12px;color:${C.textLight};margin:0 0 6px;"><a href="${SITE}/trust-and-safety/" style="color:${C.terracottaDark};text-decoration:none;">Trust &amp; safety</a> &nbsp;·&nbsp; <a href="${SITE}/terms/" style="color:${C.terracottaDark};text-decoration:none;">Terms</a> &nbsp;·&nbsp; <a href="${SITE}/privacy/" style="color:${C.terracottaDark};text-decoration:none;">Privacy</a></p>
    <p style="font-size:12px;color:${C.textLight};margin:0;">© Truffl Pets · Sydney, NSW</p>
  </td></tr>
</table></body></html>`;
}

function p(text: string): string {
  return `<p style="font-size:15px;line-height:1.65;color:#3A2E28;margin:0 0 14px;">${text}</p>`;
}
function detailsTable(rows: [string, string][]): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F3EE;border-radius:12px;padding:8px 16px;margin:8px 0 4px;">
    ${rows.map(([k, v]) => `<tr>
      <td style="font-size:13px;color:#7A6860;padding:10px 0;border-bottom:1px solid #E7DFD6;">${esc(k)}</td>
      <td style="font-size:14px;font-weight:500;color:#5C4033;padding:10px 0;border-bottom:1px solid #E7DFD6;text-align:right;">${esc(v)}</td>
    </tr>`).join('')}
  </table>`;
}

function fmtTimeOnly(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-AU', {
      hour: 'numeric', minute: '2-digit', timeZone: 'Australia/Sydney',
    }).replace(' ', '').toLowerCase();
  } catch { return iso; }
}
function fmtDayLong(d: string): string {
  try {
    return new Date(d.length === 10 ? d + 'T12:00:00+11:00' : d).toLocaleDateString('en-AU', {
      weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Australia/Sydney',
    });
  } catch { return d; }
}
// D3 (#164): every reminder that reaches a carer's own client carries a working
// unsubscribe. The layout's footnote is escaped text, so the link lives in the body.
function unsubLine(token: string, carerName: string): string {
  return `<p style="font-size:12px;line-height:1.6;color:#9B8B7E;margin:18px 0 0;">`
    + `You're getting this because ${esc(carerName)} looks after your pet. `
    + `<a href="${SITE}/reminders/?t=${esc(token)}" style="color:#9B8B7E;">Turn these reminders off</a>.</p>`;
}

// ── Recipient/data resolution ──
async function loadBooking(bookingId: string) {
  const { data: b } = await sb.from('bookings').select('*').eq('id', bookingId).single();
  if (!b) throw new Error('booking not found: ' + bookingId);
  const [cp, pp, pet, svc] = await Promise.all([
    sb.from('customer_profiles').select('user_id').eq('id', b.customer_id).single(),
    sb.from('provider_profiles').select('user_id').eq('id', b.provider_id).single(),
    b.pet_id ? sb.from('pets').select('name').eq('id', b.pet_id).single() : Promise.resolve({ data: null }),
    b.service_id ? sb.from('provider_services').select('service_type,duration_mins').eq('id', b.service_id).single() : Promise.resolve({ data: null }),
  ]);
  const [customer, provider] = await Promise.all([
    sb.from('users').select('email,first_name').eq('id', cp.data?.user_id).single(),
    sb.from('users').select('email,first_name').eq('id', pp.data?.user_id).single(),
  ]);
  return {
    booking: b,
    customer: customer.data, provider: provider.data,
    petName: pet.data?.name || 'your pet',
    serviceLabel: svc.data ? (SERVICE_LABELS[svc.data.service_type] || svc.data.service_type) : 'Service',
    durationMins: svc.data?.duration_mins ?? null,
  };
}

// ── Build the email for an event → { to[], subject, html } messages ──
async function buildMessages(type: string, payload: Record<string, unknown>) {
  const out: { to: string; subject: string; html: string; replyTo?: string }[] = [];

  if (type === 'booking_request') {
    const d = await loadBooking(payload.booking_id as string);
    if (!d.provider?.email) return out;
    out.push({
      to: d.provider.email,
      subject: `New booking request from ${d.customer?.first_name || 'a customer'}`,
      html: layout({
        preview: `New booking request from ${d.customer?.first_name || 'a customer'}`,
        heading: 'You have a new booking request',
        body: p(`Hi ${esc(d.provider.first_name || 'there')}, ${esc(d.customer?.first_name || 'a customer')} would like to book you for ${esc(d.petName)}.`) +
          detailsTable([['Customer', d.customer?.first_name || 'Customer'], ['Pet', d.petName], ['Service', d.serviceLabel], ['When', fmtWhen(d.booking.scheduled_at, d.durationMins)]]) +
          p('The sooner you respond, the better the experience for the owner.'),
        cta: { label: 'Review request', href: `${SITE}/dashboard/` },
        footnote: "You're receiving this because you're a carer on Truffl Pets.",
      }),
    });
  } else if (type === 'booking_confirmed') {
    const d = await loadBooking(payload.booking_id as string);
    if (!d.customer?.email) return out;
    out.push({
      to: d.customer.email,
      subject: `Your booking with ${d.provider?.first_name || 'your carer'} is confirmed`,
      html: layout({
        preview: 'Your booking is confirmed',
        heading: 'Your booking is confirmed',
        body: p(`Hi ${esc(d.customer.first_name || 'there')}, good news — ${esc(d.provider?.first_name || 'your carer')} has confirmed your booking for ${esc(d.petName)}.`) +
          detailsTable([['Service', d.serviceLabel], ['Carer', d.provider?.first_name || 'Carer'], ['Pet', d.petName], ['When', fmtWhen(d.booking.scheduled_at, d.durationMins)]]) +
          p("We'll let you know the moment the walk starts so you can follow along live."),
        cta: { label: 'View booking', href: `${SITE}/track/?booking=${d.booking.id}` },
        footnote: "You're receiving this because you have a booking with Truffl Pets.",
      }),
    });
  } else if (type === 'payment_failed') {
    const d = await loadBooking(payload.booking_id as string);
    if (!d.customer?.email) return out;
    const amount = d.booking.total_cents ? `$${(d.booking.total_cents / 100).toFixed(2)}` : 'the amount due';
    out.push({
      to: d.customer.email,
      subject: `Payment didn't go through for ${d.petName}'s ${d.serviceLabel.toLowerCase()}`,
      html: layout({
        preview: "We couldn't process your payment",
        heading: "We couldn't process your payment",
        body: p(`Hi ${esc(d.customer.first_name || 'there')}, we tried to charge ${amount} for ${esc(d.petName)}'s ${esc(d.serviceLabel.toLowerCase())} with ${esc(d.provider?.first_name || 'your carer')}, but it didn't go through — usually a small card issue.`) +
          p('Pop back in and retry whenever you’re ready — it only takes a moment.'),
        cta: { label: 'Retry payment', href: `${SITE}/profile/` },
        footnote: 'Your carer has already provided the service, so please retry soon.',
      }),
    });
  } else if (type === 'cover_cancellation') {
    // TRU-138: a covered walk was cancelled by its walker — page every admin
    // immediately with everything needed to act. This is the ONE operational
    // surface where stored access detail (TRU-135) appears; the footnote asks
    // for the email to be deleted once the walk is covered.
    const d = await loadBooking(payload.booking_id as string);
    const { data: admins } = await sb.from('users').select('email,first_name').eq('is_admin', true);
    if (!admins?.length) return out;
    const { data: cover } = await sb.rpc('get_cover_details', { p_booking_id: d.booking.id });
    const c = (cover ?? {}) as Record<string, string | null>;

    // Per-dog handling notes, linked from the pet profile (booking_pets with the
    // legacy single-pet fallback). The service client bypasses RLS.
    const { data: bps } = await sb.from('booking_pets').select('pet_id').eq('booking_id', d.booking.id);
    const petIds = (bps?.length ? bps.map((r: { pet_id: string }) => r.pet_id) : [d.booking.pet_id]).filter(Boolean);
    const { data: petRows } = petIds.length
      ? await sb.from('pets').select('name,breed,behaviour_notes,medical_notes,vet_name,vet_phone').in('id', petIds)
      : { data: [] as never[] };
    const dogs = (petRows ?? []) as { name: string; breed: string | null; behaviour_notes: string | null; medical_notes: string | null; vet_name: string | null; vet_phone: string | null }[];
    const dogNames = dogs.map((p) => p.name).join(' & ') || d.petName;

    const windowStr = d.booking.window_end_at
      ? `${fmtWhen(d.booking.scheduled_at, null)}–${new Date(d.booking.window_end_at).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', timeZone: 'Australia/Sydney' })}${d.durationMins ? ` · ${d.durationMins} min` : ''}`
      : fmtWhen(d.booking.scheduled_at, d.durationMins);

    const rows: [string, string][] = [
      ['Dog', dogs.map((p) => p.breed ? `${p.name} (${p.breed})` : p.name).join(' & ') || d.petName],
      ['Window', windowStr],
      ['Address', [c.address, c.suburb, c.postcode].filter(Boolean).join(', ') || '⚠ missing'],
      ['Lockbox', c.access_location || '⚠ missing — contact owner'],
      ['Code', c.access_code || '⚠ missing'],
    ];
    if (c.access_notes) rows.push(['Access notes', c.access_notes]);
    rows.push(
      ['Owner', c.owner_name || 'Owner'],
      ['Owner phone', c.owner_phone || '—'],
      ['Owner email', c.owner_email || '—'],
      ['Original walker', d.provider?.first_name || '—'],
      ['Reason', d.booking.cancel_reason || '—'],
      ['Late (<3h notice)', d.booking.late_cancellation ? 'YES' : 'no'],
    );

    const notesHtml = dogs
      .map((pet) => {
        const bits = [];
        if (pet.behaviour_notes) bits.push(`Behaviour: ${esc(pet.behaviour_notes)}`);
        if (pet.medical_notes) bits.push(`Medical: ${esc(pet.medical_notes)}`);
        if (pet.vet_name || pet.vet_phone) bits.push(`Vet: ${esc([pet.vet_name, pet.vet_phone].filter(Boolean).join(' · '))}`);
        return bits.length ? p(`<b>${esc(pet.name)}</b> — ${bits.join(' · ')}`) : '';
      })
      .filter(Boolean)
      .join('');

    for (const admin of admins) {
      if (!admin.email) continue;
      out.push({
        to: admin.email,
        subject: `🚨 Cover needed — ${dogNames} · ${fmtWhen(d.booking.scheduled_at, null)}`,
        html: layout({
          preview: `Covered walk cancelled — ${dogNames} needs cover`,
          heading: 'A covered walk needs you',
          body: p(`${esc(d.provider?.first_name || 'The walker')} cancelled a covered ${esc(d.serviceLabel.toLowerCase())}. Everything you need is below.`) +
            detailsTable(rows) +
            (notesHtml || p('No handling notes on file.')),
          cta: { label: 'Open the admin console', href: `${SITE}/admin/` },
          footnote: 'This email contains entry access details — delete it once the walk is covered.',
        }),
      });
    }
  } else if (type === 'carer_request') {
    // TRU-121/216: a customer (or guest) couldn't find a carer — the capture-flow lead.
    // One DB event, two messages: page every admin with everything needed for the candid
    // founder call (TRU-219), and confirm to the lead what happens next (TRU-220).
    const { data: rq } = await sb.from('carer_requests').select('*').eq('id', payload.request_id as string).single();
    if (!rq) return out;
    const { data: admins } = await sb.from('users').select('email,first_name').eq('is_admin', true);
    if (!admins?.length) return out;

    // Contact details come from the linked account when signed in, else the guest fields.
    let contactName: string | null = rq.contact_name;
    let contactEmail: string | null = rq.contact_email;
    let firstName: string | null = rq.contact_name;
    let petName: string | null = null;
    let petBreed: string | null = null;
    if (rq.customer_id) {
      const { data: cp } = await sb.from('customer_profiles').select('user_id').eq('id', rq.customer_id).single();
      if (cp?.user_id) {
        const { data: u } = await sb.from('users').select('email,first_name,last_name').eq('id', cp.user_id).single();
        contactName = contactName || `${u?.first_name || ''} ${u?.last_name || ''}`.trim() || null;
        contactEmail = contactEmail || u?.email || null;
        firstName = firstName || u?.first_name || null;
      }
    }
    if (rq.pet_id) {
      const { data: pet } = await sb.from('pets').select('name,breed').eq('id', rq.pet_id).single();
      petName = pet?.name || null;
      petBreed = pet?.breed || null;
    }

    const serviceLabel = rq.service_type ? (SERVICE_LABELS[rq.service_type] || rq.service_type) : 'Any service';
    const whenStr = rq.wanted_date
      ? new Date(`${rq.wanted_date}T00:00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Australia/Sydney' })
      : (rq.recurring ? 'Recurring' : 'Flexible');
    const windowStr = rq.window_start ? `${rq.window_start}${rq.window_end ? '–' + rq.window_end : ''}` : '—';
    const canAssign = !!(rq.customer_id && rq.pet_id);

    const FREQUENCY_LABELS: Record<string, string> = {
      one_off: 'Just once', weekly: 'Once a week', few_per_week: 'A few times a week', daily: 'Every weekday',
    };
    const dogName = rq.dog_name || petName;
    const dogStr = [dogName, rq.dog_breed || petBreed, rq.dog_size, rq.puppy ? 'puppy' : '']
      .filter(Boolean).join(' · ') || '—';
    const timesStr = (rq.preferred_times as string[] | null)?.length
      ? (rq.preferred_times as string[]).map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(', ')
      : '—';

    // TRU-226: why this lead exists — supply gap vs fit gap. Call-prep gold either way.
    const whyStr = rq.capture_trigger === 'browsed_unhappy'
      ? `Saw ${rq.results_seen ?? '?'} carer${rq.results_seen === 1 ? '' : 's'} — none suited`
      : rq.capture_trigger === 'filtered_out'
        ? 'Carers exist, but their filters excluded them all'
        : 'No carers in their area';

    const rows: [string, string][] = [
      ['Phone', rq.contact_phone || '⚠ missing'],
      ['Why', whyStr],
      ['Suburb', rq.suburb || '—'],
      ['Service', serviceLabel],
      ['How often', rq.frequency ? (FREQUENCY_LABELS[rq.frequency] || rq.frequency) : (rq.recurring ? 'Recurring' : 'One-off')],
      ['When', whenStr],
      ['Time window', windowStr],
      ['Preferred times', timesStr],
      ['Dog', dogStr],
      ['From', contactName || (rq.customer_id ? 'Registered customer' : 'Guest')],
      ['Email', contactEmail || '—'],
      ['Account', rq.customer_id ? `Signed-in${rq.pet_id ? ` · pet: ${petName || 'selected'}` : ' · no pet selected'}` : 'Guest (not signed up)'],
    ];

    const requester = contactName || 'Someone';
    for (const admin of admins) {
      if (!admin.email) continue;
      out.push({
        to: admin.email,
        replyTo: contactEmail || undefined,
        subject: `🔎 New lead — ${serviceLabel} in ${rq.suburb || 'unknown suburb'}${rq.contact_phone ? ` · 📞 ${rq.contact_phone}` : ''}`,
        html: layout({
          preview: `${requester} needs a walker in ${rq.suburb || 'their area'} — call them today`,
          heading: 'New captured lead — call them today',
          body: p(`${esc(requester)} searched and couldn't find the right carer. Same-day call is the bar. Here's everything for the call:`) +
            detailsTable(rows) +
            (rq.dog_temperament_note ? p(`<b>Temperament / quirks:</b> ${esc(rq.dog_temperament_note)}`) : '') +
            (rq.note ? p(`<b>Their note:</b> ${esc(rq.note)}`) : '') +
            p(canAssign
              ? 'You can assign an existing carer straight from the console, or start the stop-gap flow.'
              : 'Reply to this email to reach them, or work it from the console.'),
          cta: { label: 'Open the admin console', href: `${SITE}/admin/` },
        }),
      });
    }

    // TRU-220: lead-facing confirmation — candid framing, no price numbers, soft promises only.
    if (contactEmail) {
      out.push({
        to: contactEmail,
        subject: "We're on it — your Truffl walker request",
        html: layout({
          preview: 'Tom, our founder, will call you — usually the same day',
          heading: "We're on it 🐾",
          body: p(`Hi ${esc(firstName || 'there')}, thanks — we've got your request for ${esc(serviceLabel.toLowerCase())}${rq.suburb ? ` in ${esc(rq.suburb)}` : ''}.`) +
            p(`<b>Tom, Truffl's founder, will call you</b> — usually the same day — to talk through exactly what ${esc(dogName || 'your dog')} needs.`) +
            p("If your perfect walker isn't nearby yet, Tom walks your dog personally while we source and vet your permanent walker — so your walks can start within days, and you're never left waiting.") +
            p("When your walker is ready, we introduce you at a meet &amp; greet and hand over everything we've learned about your dog.") +
            (rq.customer_id ? '' : p('If you create your account now, booking is one tap when we call.')),
          cta: rq.customer_id ? undefined : { label: 'Create your account', href: `${SITE}/register/` },
          footnote: "Your walker sets their own rate — we'll talk pricing openly on the call, no surprises.",
        }),
      });
    }
  } else if (type === 'walk_started') {
    const { data: ws } = await sb.from('walk_sessions').select('booking_id').eq('id', payload.walk_session_id as string).single();
    if (!ws) return out;
    const d = await loadBooking(ws.booking_id);
    if (!d.customer?.email) return out;
    out.push({
      to: d.customer.email,
      subject: `${d.provider?.first_name || 'Your carer'} has started ${d.petName}'s walk`,
      html: layout({
        preview: `${d.petName}'s walk has started`,
        heading: `${esc(d.petName)}'s walk has started`,
        body: p(`Hi ${esc(d.customer.first_name || 'there')}, ${esc(d.provider?.first_name || 'your carer')} has just set off with ${esc(d.petName)}. You can watch the route live and you'll see photo updates along the way.`),
        cta: { label: 'Follow along live', href: `${SITE}/track/?booking=${d.booking.id}` },
        footnote: 'You can stop these notifications in your account settings.',
      }),
    });
  } else if (type === 'walk_completed') {
    const { data: ws } = await sb.from('walk_sessions').select('booking_id,distance_metres,duration_seconds').eq('id', payload.walk_session_id as string).single();
    if (!ws) return out;
    const d = await loadBooking(ws.booking_id);
    const dist = ws.distance_metres ? (ws.distance_metres >= 1000 ? (ws.distance_metres / 1000).toFixed(1) + ' km' : ws.distance_metres + ' m') : '—';
    const dur = ws.duration_seconds ? Math.round(ws.duration_seconds / 60) + ' min' : '—';
    const url = `${SITE}/track/?booking=${d.booking.id}`;
    if (d.customer?.email) {
      out.push({
        to: d.customer.email,
        subject: `${d.petName}'s walk is complete`,
        html: layout({
          preview: `${d.petName}'s walk is complete`,
          heading: `${esc(d.petName)}'s walk is complete`,
          body: p(`Hi ${esc(d.customer.first_name || 'there')}, ${esc(d.provider?.first_name || 'your carer')} has brought ${esc(d.petName)} home safe and sound. Here's how the walk went:`) +
            detailsTable([['Pet', d.petName], ['Carer', d.provider?.first_name || 'Carer'], ['Distance', dist], ['Duration', dur]]) +
            p('You can view the full route and any photos from the walk anytime.'),
          cta: { label: 'See the walk', href: url },
        }),
      });
    }
    if (d.provider?.email) {
      out.push({
        to: d.provider.email,
        subject: `Walk complete — ${d.petName}`,
        html: layout({
          preview: `${d.petName}'s walk is complete`,
          heading: `${esc(d.petName)}'s walk is complete`,
          body: p(`Hi ${esc(d.provider.first_name || 'there')}, nice work — you've wrapped up ${esc(d.petName)}'s walk.`) +
            detailsTable([['Pet', d.petName], ['Owner', d.customer?.first_name || 'Owner'], ['Distance', dist], ['Duration', dur]]) +
            p('Thanks for the great care.'),
          cta: { label: 'View summary', href: url },
        }),
      });
    }
  } else if (type === 'new_message') {
    const { data: m } = await sb.from('messages').select('booking_id,sender_id,body').eq('id', payload.message_id as string).single();
    if (!m) return out;
    const d = await loadBooking(m.booking_id);
    const { data: cp } = await sb.from('customer_profiles').select('user_id').eq('id', d.booking.customer_id).single();
    const senderIsCustomer = cp?.user_id === m.sender_id;
    const recipient = senderIsCustomer ? d.provider : d.customer;
    const sender = senderIsCustomer ? d.customer : d.provider;
    if (!recipient?.email) return out;
    const snippet = (m.body || '').slice(0, 140);
    out.push({
      to: recipient.email,
      subject: `New message from ${sender?.first_name || 'Truffl'}`,
      html: layout({
        preview: `New message from ${sender?.first_name || 'someone'}`,
        heading: `New message from ${esc(sender?.first_name || 'Truffl')}`,
        body: p(`Hi ${esc(recipient.first_name || 'there')}, you have a new message:`) +
          p(`<em style="color:#5C4033;">“${esc(snippet)}”</em>`) +
          p('Reply directly in your Truffl messages to keep everything in one place.'),
        cta: { label: 'Reply in Truffl', href: `${SITE}/messages/?booking=${d.booking.id}` },
        footnote: 'Please keep messages on Truffl so there is a record.',
      }),
    });
  } else if (type === 'job_reminder') {
    // D3 (#164). The evening before, to the carer's own client. Own-client jobs only:
    // a Truffl booking's owner gets marketplace mail on their own settings, not the carer's.
    const { data: j } = await sb.from('jobs')
      .select('id,provider_user_id,client_id,title,service_type,starts_at,ends_at,notes,status,price_cents')
      .eq('id', payload.job_id as string).single();
    if (!j || j.status !== 'scheduled' || !j.client_id) return out;
    const [{ data: c }, { data: carer }, { data: rs }, { data: jp }] = await Promise.all([
      sb.from('clients').select('first_name,email,address,suburb,postcode,reminders_opt_out,reminder_token').eq('id', j.client_id).single(),
      sb.from('users').select('email,first_name,last_name').eq('id', j.provider_user_id).single(),
      sb.from('reminder_settings').select('signature').eq('provider_user_id', j.provider_user_id).maybeSingle(),
      sb.from('job_pets').select('client_pets(name)').eq('job_id', j.id),
    ]);
    if (!c?.email || c.reminders_opt_out) return out;
    // PostgREST returns the to-one embed as an object; its generated types say array.
    // Accept either so a client-library bump cannot silently drop the pet names.
    type PetEmbed = { client_pets?: { name?: string } | { name?: string }[] | null };
    const pets = ((jp ?? []) as unknown as PetEmbed[])
      .flatMap((r) => (Array.isArray(r.client_pets) ? r.client_pets : [r.client_pets]))
      .map((cp) => cp?.name).filter(Boolean) as string[];
    const who = pets.length ? pets.join(' and ') : 'your dog';
    const carerName = [carer?.first_name, carer?.last_name].filter(Boolean).join(' ') || 'your carer';
    const word = SERVICE_WORD[j.service_type] || 'visit';
    const mins = Math.round((new Date(j.ends_at).getTime() - new Date(j.starts_at).getTime()) / 60000);
    const where = [c.address, c.suburb].filter(Boolean).join(', ');
    out.push({
      to: c.email,
      replyTo: carer?.email || REPLY_TO,
      subject: `Tomorrow: ${who}'s ${word} at ${fmtTimeOnly(j.starts_at)}`,
      html: layout({
        preview: `${who}'s ${word} with ${carerName} is tomorrow at ${fmtTimeOnly(j.starts_at)}`,
        heading: `${esc(who)}'s ${esc(word)} is tomorrow`,
        body: p(`Hi ${esc(c.first_name || 'there')}, just a reminder that ${esc(carerName)} is booked in for ${esc(who)} tomorrow.`) +
          detailsTable([
            ['When', `${fmtDayLong(j.starts_at)}, ${fmtTimeOnly(j.starts_at)}`],
            ['How long', `${mins} min`],
            ['Service', SERVICE_LABELS[j.service_type] || j.service_type],
            ...(where ? [['Where', where] as [string, string]] : []),
          ]) +
          (j.notes ? p(`<em style="color:#5C4033;">${esc(j.notes)}</em>`) : '') +
          p(`If anything has changed, just reply to this email and it goes straight to ${esc(carer?.first_name || 'your carer')}.`) +
          (rs?.signature ? p(`<em style="color:#7A6860;">${esc(rs.signature)}</em>`) : '') +
          unsubLine(c.reminder_token, carerName),
        footnote: `Sent on behalf of ${carerName} through Truffl Pets.`,
      }),
    });
  } else if (type === 'run_sheet') {
    // D3 (#164). The carer's own day, jobs and Truffl bookings together, from the same
    // query the calendar feed uses so the two can never disagree.
    const providerUserId = String(payload.provider_user_id || '');
    const date = String(payload.date || '');
    const [{ data: carer }, { data: rows }] = await Promise.all([
      sb.from('users').select('email,first_name').eq('id', providerUserId).single(),
      sb.rpc('run_sheet_rows', { p_user: providerUserId, p_date: date }),
    ]);
    const list = (rows ?? []) as { kind: string; summary: string; location: string | null; starts_at: string; ends_at: string }[];
    if (!carer?.email || !list.length) return out;
    const lines = list.map((r) => {
      const mins = Math.round((new Date(r.ends_at).getTime() - new Date(r.starts_at).getTime()) / 60000);
      return `<tr>
        <td style="font-size:14px;font-weight:600;color:#5C4033;padding:10px 12px 10px 0;border-bottom:1px solid #E7DFD6;white-space:nowrap;vertical-align:top;">${esc(fmtTimeOnly(r.starts_at))}</td>
        <td style="font-size:14px;color:#3A2E28;padding:10px 0;border-bottom:1px solid #E7DFD6;">
          ${esc(r.summary || 'Job')}
          <div style="font-size:12px;color:#7A6860;margin-top:2px;">${mins} min${r.location ? ' · ' + esc(r.location) : ''}</div>
        </td></tr>`;
    }).join('');
    out.push({
      to: carer.email,
      subject: `Today: ${list.length} ${list.length === 1 ? 'job' : 'jobs'}`,
      html: layout({
        preview: `${list.length} on today, first at ${fmtTimeOnly(list[0].starts_at)}`,
        heading: `Your day: ${list.length} ${list.length === 1 ? 'job' : 'jobs'}`,
        body: p(`Morning ${esc(carer.first_name || 'there')}, here's ${esc(fmtDayLong(date))}.`) +
          `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F3EE;border-radius:12px;padding:4px 16px;margin:8px 0 4px;">${lines}</table>`,
        cta: { label: 'Open your schedule', href: `${SITE}/schedule/?d=${esc(date)}` },
        footnote: 'You can change when this arrives, or turn it off, in your schedule settings.',
      }),
    });
  } else if (type === 'invoice_overdue') {
    // D3 (#164). Truffl never holds this money: the nudge points at the carer's own invoice,
    // which carries their bank details.
    const { data: inv } = await sb.from('invoices')
      .select('id,provider_user_id,client_id,number,status,due_on,total_cents,share_token,share_revoked_at')
      .eq('id', payload.invoice_id as string).single();
    if (!inv || inv.status !== 'unpaid' || inv.share_revoked_at) return out;
    const [{ data: c }, { data: carer }] = await Promise.all([
      sb.from('clients').select('first_name,email,reminders_opt_out,reminder_token').eq('id', inv.client_id).single(),
      sb.from('users').select('email,first_name,last_name').eq('id', inv.provider_user_id).single(),
    ]);
    if (!c?.email || c.reminders_opt_out) return out;
    const carerName = [carer?.first_name, carer?.last_name].filter(Boolean).join(' ') || 'your carer';
    const amount = '$' + ((inv.total_cents || 0) / 100).toFixed(2);
    out.push({
      to: c.email,
      replyTo: carer?.email || REPLY_TO,
      subject: `Reminder: invoice ${inv.number} (${amount})`,
      html: layout({
        preview: `Invoice ${inv.number} for ${amount} is still outstanding`,
        heading: `A gentle reminder about invoice ${esc(inv.number)}`,
        body: p(`Hi ${esc(c.first_name || 'there')}, invoice ${esc(inv.number)} from ${esc(carerName)} is still showing as unpaid.`) +
          detailsTable([['Invoice', inv.number], ['Amount', amount], ['Was due', fmtDayLong(String(inv.due_on))]]) +
          p('The invoice has the payment details on it. If you have already paid, nothing to do — it can take a day or two to be marked off.') +
          p(`Any questions, reply to this email and it goes straight to ${esc(carer?.first_name || 'your carer')}.`) +
          unsubLine(c.reminder_token, carerName),
        cta: { label: 'View the invoice', href: `${SITE}/invoice/?t=${esc(inv.share_token)}` },
        footnote: `Sent on behalf of ${carerName}. Payment goes directly to them; Truffl takes nothing.`,
      }),
    });
  }
  return out;
}

// ── TRU-120: QA sweep ──
// Fires every production message body at one allowlisted address so the
// cross-client / deliverability pass can be done in a single sweep.
//
// Deliberately NOT a set of hand-written preview templates: it calls the real
// buildMessages() against rows that already exist and only overrides the
// recipient. That way the sweep exercises the true production renderer AND the
// real data resolution — a preview with its own copy of the bodies would drift
// from production and QA the wrong HTML, which is the whole trap this ticket
// exists to avoid. It writes nothing, so there is no test data to clean up.

async function previewAllowed(to: string): Promise<boolean> {
  const addr = to.trim().toLowerCase();
  if (!addr) return false;
  if (QA_EMAIL_ALLOWLIST.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean).includes(addr)) {
    return true;
  }
  const { data } = await sb.from('users').select('email').eq('is_admin', true);
  return (data ?? []).some((u: { email: string | null }) => (u.email ?? '').toLowerCase() === addr);
}

// Find one representative row per event type. Anything with no suitable row is
// reported as skipped rather than failing the sweep.
async function previewSources(): Promise<{ type: string; payload: Record<string, unknown> }[]> {
  const out: { type: string; payload: Record<string, unknown> }[] = [];

  const { data: booking } = await sb.from('bookings')
    .select('id').eq('is_meet_and_greet', false).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (booking) {
    out.push({ type: 'booking_request', payload: { booking_id: booking.id } });
    out.push({ type: 'booking_confirmed', payload: { booking_id: booking.id } });
    out.push({ type: 'payment_failed', payload: { booking_id: booking.id } });
  }

  // Cover alerts need a booking that actually went through the cover flow.
  const { data: covered } = await sb.from('bookings')
    .select('id').neq('cover_status', 'none').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (covered) out.push({ type: 'cover_cancellation', payload: { booking_id: covered.id } });

  const { data: walk } = await sb.from('walk_sessions')
    .select('id').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (walk) {
    out.push({ type: 'walk_started', payload: { walk_session_id: walk.id } });
    out.push({ type: 'walk_completed', payload: { walk_session_id: walk.id } });
  }

  const { data: message } = await sb.from('messages')
    .select('id').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (message) out.push({ type: 'new_message', payload: { message_id: message.id } });

  const { data: lead } = await sb.from('carer_requests')
    .select('id').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (lead) out.push({ type: 'carer_request', payload: { request_id: lead.id } });

  // D3 (#164). The reminders go to a carer's own clients, so the sweep matters more here
  // than anywhere else: these bodies are the ones a stranger sees.
  const { data: job } = await sb.from('jobs')
    .select('id').eq('status', 'scheduled').not('client_id', 'is', null)
    .order('starts_at', { ascending: false }).limit(1).maybeSingle();
  if (job) out.push({ type: 'job_reminder', payload: { job_id: job.id } });

  const { data: sheetJob } = await sb.from('jobs')
    .select('provider_user_id,starts_at').order('starts_at', { ascending: false }).limit(1).maybeSingle();
  if (sheetJob) {
    out.push({ type: 'run_sheet', payload: {
      provider_user_id: sheetJob.provider_user_id,
      date: new Date(sheetJob.starts_at).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }),
    } });
  }

  const { data: inv } = await sb.from('invoices')
    .select('id').eq('status', 'unpaid').order('issued_on', { ascending: false }).limit(1).maybeSingle();
  if (inv) out.push({ type: 'invoice_overdue', payload: { invoice_id: inv.id } });

  return out;
}

async function runPreviewSweep(to: string) {
  const sources = await previewSources();
  const results: { type: string; subject: string; ok: boolean; status?: number; error?: unknown }[] = [];
  const skipped: string[] = [];

  for (const src of sources) {
    let messages;
    try {
      messages = await buildMessages(src.type, src.payload);
    } catch (e) {
      skipped.push(`${src.type} (${String((e as Error)?.message || e)})`);
      continue;
    }
    if (!messages.length) { skipped.push(`${src.type} (no recipients resolved)`); continue; }
    for (const m of messages) {
      // Recipient forced to the QA address; [QA] prefix so a sweep is never
      // mistaken for real mail landing in an admin inbox.
      const r = await sendEmail({ ...m, to, subject: `[QA] ${m.subject}` });
      results.push({ type: src.type, subject: m.subject, ok: r.ok, status: r.status, error: r.error ?? undefined });
    }
  }

  const expected = ['booking_request', 'booking_confirmed', 'payment_failed', 'cover_cancellation',
    'walk_started', 'walk_completed', 'new_message', 'carer_request',
    'job_reminder', 'run_sheet', 'invoice_overdue'];
  for (const t of expected) {
    if (!sources.some((s) => s.type === t) && !skipped.some((s) => s.startsWith(t))) {
      skipped.push(`${t} (no source row in the database)`);
    }
  }

  return { to, sent: results.length, allOk: results.every((r) => r.ok), skipped, results };
}

// ── Resend send with retry on 429 ──
async function sendEmail(msg: { to: string; subject: string; html: string; replyTo?: string }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      // TRU-120: always ship a text/plain alternative alongside the HTML —
      // html-only mail scores worse with spam filters.
      body: JSON.stringify({ from: FROM, reply_to: msg.replyTo || REPLY_TO, to: msg.to, subject: msg.subject, html: msg.html, text: htmlToText(msg.html) }),
    });
    if (res.status !== 429) {
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, id: (data as { id?: string }).id, error: res.ok ? null : data };
    }
    await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
  }
  return { ok: false, status: 429, error: 'rate limited' };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (!timingSafeEqual(req.headers.get('x-webhook-secret') ?? '', WEBHOOK_SECRET)) {
    return new Response('Unauthorized', { status: 401 });
  }
  let payload: Record<string, unknown>;
  try { payload = await req.json(); } catch { return new Response('Bad JSON', { status: 400 }); }

  const type = String(payload.type || '');
  try {
    // TRU-120 QA sweep. Guarded by the shared secret above AND an address
    // allowlist, so a leaked secret still can't turn this into an open relay.
    if (type === 'preview') {
      const to = String(payload.to || '');
      if (!(await previewAllowed(to))) {
        return new Response(JSON.stringify({ error: 'Recipient not allowlisted for QA previews' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      const summary = await runPreviewSweep(to);
      return new Response(JSON.stringify(summary), {
        status: summary.allOk ? 200 : 502, headers: { 'Content-Type': 'application/json' },
      });
    }

    const messages = await buildMessages(type, payload);
    if (!messages.length) {
      return new Response(JSON.stringify({ skipped: true, type }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const results = [];
    for (const m of messages) {
      results.push(await sendEmail(m));
    }
    const allOk = results.every((r) => r.ok);
    return new Response(JSON.stringify({ type, sent: results.length, allOk, results }), {
      status: allOk ? 200 : 502, headers: { 'Content-Type': 'application/json' },
    });
  } catch (e) {
    console.error('send-notification error', type, e);
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
});
