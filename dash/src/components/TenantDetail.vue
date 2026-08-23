<script setup lang="ts">
/**
 * One client, everything about them.
 *
 * The order is the order you need it in: is this thing switched on and
 * configured, what has it done lately, and what is it about to do. The draft
 * review is at the bottom because it is a once-per-client job, but it is the
 * only screen here that changes what the replies say.
 */
import { onMounted, ref, watch } from 'vue';
import { api, ago, money, type ChecklistItem, type TenantDetail, type TogglePatch } from '../api';
import DraftEditor from './DraftEditor.vue';
import { usePolling } from '../poll';

const props = defineProps<{ id: string }>();

const data = ref<TenantDetail | null>(null);
const checklist = ref<ChecklistItem[]>([]);
const error = ref('');
const busy = ref('');
const snippetResult = ref('');

async function load() {
  error.value = '';
  try {
    data.value = await api.tenant(props.id);
    checklist.value = data.value.checklist;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
onMounted(load);
usePolling(load);
watch(() => props.id, load);

async function patch(change: TogglePatch, label: string) {
  busy.value = label;
  error.value = '';
  try {
    const res = await api.patchTenant(props.id, change);
    if (res.tenant && data.value) data.value.tenant = res.tenant;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = '';
    await load();
  }
}

async function runSnippetCheck() {
  busy.value = 'snippet';
  snippetResult.value = '';
  try {
    const res = await api.snippetCheck(props.id);
    snippetResult.value = res.reason;
    checklist.value = res.checklist;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = '';
  }
}

/**
 * Owner emails are editable here because nothing else fills them in: the site
 * never says which inbox the owner wants their leads in, and a client with
 * none set can be sent nothing at all.
 */
const NEWLINE = '\n';
const ownerEmails = ref('');
/** Set once the box has been typed in, so a poll cannot overwrite it. */
const emailsEdited = ref(false);

watch(
  () => data.value?.tenant.ownerEmails,
  (list) => {
    if (emailsEdited.value) return;
    ownerEmails.value = (list ?? []).join(NEWLINE);
  },
  { immediate: true },
);

async function saveOwnerEmails() {
  const list = ownerEmails.value
    .split(NEWLINE)
    .map((line) => line.trim())
    .filter(Boolean);
  await patch({ owner_emails: list }, 'emails');
  emailsEdited.value = false;
}

const openLead = (id: string) => {
  location.hash = `/leads/${id}`;
};

const copy = (text: string) => navigator.clipboard?.writeText(text);
</script>

<template>
  <p v-if="error" class="err">{{ error }}</p>
  <p v-if="!data" class="muted">Loading…</p>

  <template v-else>
    <div class="spread" style="margin-bottom: 12px">
      <div>
        <h2 style="margin: 0; font-size: 20px">{{ data.tenant.name }}</h2>
        <span class="muted mono small">
          {{ data.tenant.slug }} · {{ data.tenant.domain ?? 'no domain' }} ·
          {{ data.tenant.status }}
        </span>
      </div>
      <div class="row">
        <a href="#/tenants" class="small">← all clients</a>
        <button class="act" @click="load">Refresh</button>
      </div>
    </div>

    <!-- ---------------------------------------------------------------- -->
    <div class="grid2">
      <div class="card">
        <h3>Onboarding</h3>
        <div v-for="item in checklist" :key="item.key" class="check" :class="{ done: item.done }">
          <span class="box">{{ item.done ? '✓' : '·' }}</span>
          <span>
            <span class="label">{{ item.label }}</span><br />
            <span class="detail">{{ item.detail }}</span>
          </span>
        </div>
        <div class="row" style="margin-top: 10px">
          <button class="act" @click="runSnippetCheck" :disabled="busy === 'snippet'">
            {{ busy === 'snippet' ? 'Checking…' : 'Check their site for the snippet' }}
          </button>
          <span v-if="snippetResult" class="small muted">{{ snippetResult }}</span>
        </div>
        <div style="margin-top: 10px">
          <span class="detail muted small">Paste before &lt;/body&gt;:</span>
          <div class="row" style="margin-top: 4px">
            <code style="flex: 1; word-break: break-all">{{ data.snippet }}</code>
            <button class="act" @click="copy(data.snippet)">Copy</button>
          </div>
        </div>
      </div>

      <div class="card">
        <h3>Switches</h3>
        <div class="toggles">
          <label class="toggle" :class="{ off: data.tenant.aiRepliesEnabled === false }">
            <input
              type="checkbox"
              :checked="data.tenant.aiRepliesEnabled !== false"
              @change="patch({ ai_replies_enabled: ($event.target as HTMLInputElement).checked }, 'ai')"
            />
            Reply to new leads
          </label>
          <label class="toggle" :class="{ off: data.tenant.followUpsEnabled === false }">
            <input
              type="checkbox"
              :checked="data.tenant.followUpsEnabled !== false"
              @change="patch({ follow_ups_enabled: ($event.target as HTMLInputElement).checked }, 'fu')"
            />
            Follow up on estimates
          </label>
          <label class="toggle" :class="{ off: data.tenant.afterHoursEnabled === false }">
            <input
              type="checkbox"
              :checked="data.tenant.afterHoursEnabled !== false"
              @change="patch({ after_hours_enabled: ($event.target as HTMLInputElement).checked }, 'ah')"
            />
            After-hours handling
          </label>
          <label class="toggle" :class="{ 'danger-on': data.tenant.status === 'paused' }">
            <input
              type="checkbox"
              :checked="data.tenant.status === 'paused'"
              @change="patch({ paused: ($event.target as HTMLInputElement).checked }, 'paused')"
            />
            Paused — sends nothing at all
          </label>
        </div>

        <h3 style="margin-top: 14px">Owner emails</h3>
        <p v-if="!data.tenant.ownerEmails?.length" class="small">
          <span class="chip bad">none set</span>
          Nothing can be sent, and no lead notification has anywhere to go.
        </p>
        <textarea
          v-model="ownerEmails"
          rows="3"
          class="mono"
          placeholder="ray@theirdomain.com"
          @input="emailsEdited = true"
        ></textarea>
        <div class="row" style="margin-top: 6px">
          <button class="act" @click="saveOwnerEmails" :disabled="busy === 'emails'">
            {{ busy === 'emails' ? 'Saving…' : 'Save addresses' }}
          </button>
          <span class="muted small">One per line. Every lead notification goes to all of them.</span>
        </div>

        <h3 style="margin-top: 14px">Mail</h3>
        <table>
          <tbody>
            <tr v-for="d in data.domains" :key="d.domain">
              <td class="mono">{{ d.domain }}</td>
              <td>
                <span class="chip" :class="d.status === 'verified' ? 'ok' : 'warn'">
                  {{ d.status }}
                </span>
              </td>
              <td class="small">
                <span :class="d.spf_ok ? '' : 'muted'">SPF</span> ·
                <span :class="d.dkim_ok ? '' : 'muted'">DKIM</span> ·
                <span :class="d.dmarc_ok ? '' : 'muted'">DMARC</span>
              </td>
            </tr>
            <tr v-if="data.domains.length === 0">
              <td class="muted small">
                No domain. <code>pnpm onboard:domain {{ data.tenant.slug }} &lt;domain&gt;</code>
              </td>
            </tr>
          </tbody>
        </table>
        <p class="small muted" style="margin: 8px 0 0">
          Bounce rate {{ (data.tenant.bounceRate * 100).toFixed(1) }}% over
          {{ data.tenant.sent }} sends (30d) · BCC address
          <code>{{ data.tenant.inboundAddress ?? '—' }}</code>
        </p>
      </div>
    </div>

    <!-- ---------------------------------------------------------------- -->
    <div class="card">
      <h3>Recent leads</h3>
      <table>
        <thead>
          <tr>
            <th>Received</th>
            <th>Name</th>
            <th>Service</th>
            <th>Urgency</th>
            <th>AI</th>
            <th>Status</th>
            <th>Answered in</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="l in data.leads" :key="l.id" class="click" @click="openLead(l.id)">
            <td class="small">
              {{ ago(l.receivedAt) }}
              <span v-if="l.afterHours" class="chip">after hours</span>
            </td>
            <td>{{ l.name ?? '—' }}<br /><span class="muted mono small">{{ l.email ?? '' }}</span></td>
            <td class="small">{{ l.serviceType ?? '—' }}</td>
            <td>
              <span v-if="l.urgency" class="chip" :class="l.urgency === 'emergency' ? 'bad' : ''">
                {{ l.urgency }}
              </span>
            </td>
            <td>
              <span
                class="chip"
                :class="{ ok: l.aiStatus === 'replied', bad: l.aiStatus === 'blocked', warn: l.aiStatus === 'notified' }"
              >
                {{ l.aiStatus }}
              </span>
            </td>
            <td class="small">{{ l.status }}</td>
            <td class="small">
              <template v-if="l.firstResponseAt">
                {{
                  Math.max(
                    0,
                    Math.round(
                      (new Date(l.firstResponseAt).getTime() - new Date(l.receivedAt).getTime()) /
                        1000,
                    ),
                  )
                }}s
              </template>
              <span v-else class="muted">—</span>
            </td>
          </tr>
          <tr v-if="data.leads.length === 0">
            <td colspan="7" class="muted">No leads yet.</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- ---------------------------------------------------------------- -->
    <div class="card" v-if="data.quotes.length > 0">
      <h3>Estimates</h3>
      <table>
        <thead>
          <tr>
            <th>Customer</th>
            <th>Service</th>
            <th class="num">Amount</th>
            <th>Sent</th>
            <th>Status</th>
            <th class="num">Chases left</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="q in data.quotes" :key="q.id">
            <td>
              {{ q.customer_name ?? '—' }}
              <span v-if="q.needs_review" class="chip warn">needs review</span>
              <br /><span class="muted mono small">{{ q.customer_email ?? '' }}</span>
            </td>
            <td class="small">{{ q.service ?? '—' }}</td>
            <td class="num">{{ money(q.amount_cents) }}</td>
            <td class="small">{{ ago(q.sent_at) }}</td>
            <td class="small">
              {{ q.status }}
              <span v-if="q.stopped_at" class="chip">stopped: {{ q.stop_reason }}</span>
            </td>
            <td class="num">{{ q.pending_follow_ups }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- ---------------------------------------------------------------- -->
    <DraftEditor v-if="data.draft" :draft="data.draft" @approved="load" />
    <div v-else class="card">
      <h3>Business profile</h3>
      <p class="small muted" v-if="data.tenant.approvedAt">
        Approved {{ new Date(data.tenant.approvedAt).toISOString().slice(0, 10) }}. Re-read their
        site with <code>pnpm onboard {{ data.tenant.domain ?? 'their-domain.com' }}</code> to draft
        a new one.
      </p>
      <p class="small muted" v-else>
        No draft pending and nobody has approved this profile. Run
        <code>pnpm onboard {{ data.tenant.domain ?? 'their-domain.com' }}</code>.
      </p>
    </div>
  </template>
</template>
