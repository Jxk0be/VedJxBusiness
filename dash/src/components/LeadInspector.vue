<script setup lang="ts">
/**
 * One lead, and everything that happened to it.
 *
 * The guide calls this a "lead inspector" and says you will read these
 * constantly in the first months. That is right, and it is why this screen
 * shows the model's classification next to the reply it wrote next to whether
 * the message was actually delivered: tone drift, a mis-classified emergency
 * and a bounced address all look identical from the outside.
 *
 * Regenerate and resend are here rather than anywhere prettier because they
 * are the two things you want at the exact moment you spot one of those.
 */
import { onMounted, ref, watch } from 'vue';
import { api, ago, type LeadDetail } from '../api';

const props = defineProps<{ id: string }>();

const data = ref<LeadDetail | null>(null);
const error = ref('');
const busy = ref('');
const said = ref('');

async function load() {
  error.value = '';
  try {
    data.value = await api.lead(props.id);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
onMounted(load);
watch(() => props.id, load);

async function regenerate() {
  if (!confirm('Re-run the model and send a fresh reply to this customer?')) return;
  busy.value = 'regen';
  said.value = '';
  try {
    await api.regenerate(props.id);
    said.value = 'Queued. The worker picks it up within five seconds.';
    setTimeout(load, 6000);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = '';
  }
}

async function resend(messageId: string) {
  if (!confirm('Send this message again, exactly as it is?')) return;
  busy.value = messageId;
  said.value = '';
  try {
    const res = await api.resend(messageId);
    said.value = res.skipped ? 'Already sent under that key; nothing went out.' : 'Sent again.';
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = '';
  }
}

/** The lead row is passed through untyped — it is a wide table read as-is. */
const field = (key: string): string => {
  const value = data.value?.lead?.[key];
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};
</script>

<template>
  <p v-if="error" class="err">{{ error }}</p>
  <p v-if="!data" class="muted">Loading…</p>

  <template v-else>
    <div class="spread" style="margin-bottom: 12px">
      <div>
        <h2 style="margin: 0; font-size: 20px">{{ field('name') }}</h2>
        <span class="muted small">
          {{ data.lead.tenant_name }} · {{ ago(field('received_at')) }}
        </span>
      </div>
      <div class="row">
        <a href="#/leads" class="small">← all leads</a>
        <button class="act danger" @click="regenerate" :disabled="busy !== ''">
          {{ busy === 'regen' ? 'Queued…' : 'Regenerate reply' }}
        </button>
        <button class="act" @click="load">Refresh</button>
      </div>
    </div>
    <p v-if="said" class="small" style="color: var(--ok)">{{ said }}</p>

    <div class="grid2">
      <div class="card">
        <h3>What they sent</h3>
        <p style="white-space: pre-wrap; margin: 0 0 10px">{{ field('message') }}</p>
        <table>
          <tbody>
            <tr><th>Email</th><td class="mono">{{ field('email') }}</td></tr>
            <tr><th>Phone</th><td class="mono">{{ field('phone') }}</td></tr>
            <tr><th>Page</th><td class="small">{{ field('page_url') }}</td></tr>
            <tr><th>Consent</th><td class="small">{{ field('consent_text') }}</td></tr>
            <tr v-if="data.lead.service_address"><th>Address</th><td>{{ field('service_address') }}</td></tr>
            <tr v-if="data.lead.equipment"><th>Equipment</th><td>{{ field('equipment') }}</td></tr>
            <tr v-if="data.lead.intake_notes"><th>Intake</th><td>{{ field('intake_notes') }}</td></tr>
            <tr v-if="data.lead.callback_window"><th>Callback</th><td>{{ field('callback_window') }}</td></tr>
          </tbody>
        </table>
      </div>

      <div class="card">
        <h3>What the model decided</h3>
        <div class="row" style="margin-bottom: 10px">
          <span class="chip info">{{ field('service_type') }}</span>
          <span class="chip" :class="field('urgency') === 'emergency' ? 'bad' : ''">
            {{ field('urgency') }}
          </span>
          <span class="chip">value: {{ field('est_value_band') }}</span>
          <span
            class="chip"
            :class="{
              ok: field('ai_status') === 'replied',
              bad: field('ai_status') === 'blocked',
              warn: field('ai_status') === 'notified',
            }"
          >
            {{ field('ai_status') }}
          </span>
          <span v-if="data.lead.after_hours" class="chip">after hours</span>
        </div>

        <p v-if="data.guardrail" class="err">
          <strong>Guardrail tripped — the reply was withheld.</strong><br />
          <span class="small mono">{{ JSON.stringify(data.guardrail.meta) }}</span>
        </p>
        <p v-if="data.lead.ai_notes" class="small muted">{{ field('ai_notes') }}</p>

        <table style="margin-top: 8px">
          <tbody>
            <tr><th>Received</th><td class="small">{{ field('received_at') }}</td></tr>
            <tr><th>Answered</th><td class="small">{{ field('first_response_at') }}</td></tr>
            <tr><th>Status</th><td class="small">{{ field('status') }}</td></tr>
            <tr>
              <th>Outcome</th>
              <td class="small">
                {{ data.lead.outcome_marked_at ? field('outcome_marked_at') : 'not marked' }}
              </td>
            </tr>
            <tr v-if="data.lead.urgent_alert_sent_at">
              <th>Urgent alert</th>
              <td class="small">{{ field('urgent_alert_sent_at') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="card thread">
      <h3>Mail</h3>
      <div
        v-for="m in data.messages"
        :key="m.id"
        class="msg"
        :class="{ inbound: m.direction === 'inbound' }"
      >
        <header>
          <strong>{{ m.subject ?? '(no subject)' }}</strong>
          <span class="muted mono">{{ (m.recipients?.to ?? []).join(', ') }}</span>
          <span
            class="chip"
            :class="{
              ok: m.delivery_status === 'delivered',
              bad: ['bounced', 'complained', 'failed'].includes(m.delivery_status),
              warn: m.delivery_status === 'queued',
            }"
          >
            {{ m.delivery_status }}
          </span>
          <span class="muted small">{{ ago(m.created_at) }}</span>
          <button
            v-if="m.direction === 'outbound'"
            class="act"
            style="margin-left: auto"
            :disabled="busy !== ''"
            @click="resend(m.id)"
          >
            Send again
          </button>
        </header>
        <div class="body">{{ m.body }}</div>
        <p v-if="m.failed_reason" class="err small" style="margin: 0 10px 10px">
          {{ m.failed_reason }}
        </p>
      </div>
      <p v-if="data.messages.length === 0" class="muted small">Nothing was sent for this lead.</p>
    </div>

    <div class="grid2">
      <div class="card">
        <h3>Events</h3>
        <table>
          <tbody>
            <tr v-for="(e, i) in data.events" :key="i">
              <td class="small mono">{{ e.type }}</td>
              <td class="small muted">{{ ago(e.created_at) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="card">
        <h3>Jobs</h3>
        <table>
          <tbody>
            <tr v-for="j in data.jobs" :key="j.id">
              <td class="small mono">{{ j.type }}</td>
              <td>
                <span class="chip" :class="{ bad: j.status === 'failed', ok: j.status === 'done' }">
                  {{ j.status }}
                </span>
              </td>
              <td class="num small">{{ j.attempts }}</td>
              <td class="small" style="color: var(--bad)">{{ j.last_error ?? '' }}</td>
            </tr>
            <tr v-if="data.jobs.length === 0">
              <td class="muted small">No jobs — this lead was never queued.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </template>
</template>
