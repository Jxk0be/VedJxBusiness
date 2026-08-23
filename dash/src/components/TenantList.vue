<script setup lang="ts">
/**
 * Every client on one screen.
 *
 * Ordered by leads this week, but the column that earns its place is the last
 * one: what is unfinished. A client whose profile was never approved, or whose
 * snippet fell off their site in a redesign, looks healthy in every other
 * column right up until the Monday report says zero.
 */
import { onMounted, ref } from 'vue';
import { api, ago, type Tenant, type Totals } from '../api';
import { usePolling } from '../poll';

const tenants = ref<Tenant[]>([]);
const totals = ref<Totals | null>(null);
const error = ref('');
const loading = ref(true);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const data = await api.tenants();
    tenants.value = data.tenants;
    totals.value = data.totals;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);
usePolling(load);

/** What is stopping this client from working, in the order it would bite. */
function gaps(t: Tenant): string[] {
  const out: string[] = [];
  if (!t.verifiedDomain) out.push('no sending domain');
  if (!t.approvedAt) out.push(t.draftProfileId ? 'draft unreviewed' : 'profile unapproved');
  if (!t.snippetSeenAt) out.push('snippet not seen');
  if (!t.ownerEmails || t.ownerEmails.length === 0) out.push('no owner email');
  return out;
}

const delta = (t: Tenant) => t.leads - t.previousLeads;

const open = (id: string) => {
  location.hash = `/tenants/${id}`;
};
</script>

<template>
  <div class="spread" style="margin-bottom: 12px">
    <div class="row small muted" v-if="totals">
      <span><strong>{{ totals.tenants }}</strong> clients</span>
      <span><strong>{{ totals.leads }}</strong> leads / 7d</span>
      <span :class="{ chip: true, bad: totals.failedJobs > 0 }" v-if="totals.failedJobs > 0">
        {{ totals.failedJobs }} failed jobs
      </span>
      <span class="chip warn" v-if="totals.silent > 0">{{ totals.silent }} silent this week</span>
      <span class="chip warn" v-if="totals.unconfigured > 0">
        {{ totals.unconfigured }} half-configured
      </span>
    </div>
    <button class="act" @click="load" :disabled="loading">Refresh</button>
  </div>

  <p v-if="error" class="err">{{ error }}</p>

  <div class="card">
    <table>
      <thead>
        <tr>
          <th>Client</th>
          <th class="num">Leads 7d</th>
          <th class="num">Δ</th>
          <th class="num">Answered</th>
          <th class="num">Blocked</th>
          <th class="num">Bounce</th>
          <th class="num">Failed</th>
          <th>Last lead</th>
          <th>Needs</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="t in tenants"
          :key="t.id"
          class="click"
          @click="open(t.id)"
        >
          <td>
            <strong>{{ t.name }}</strong>
            <span v-if="t.status !== 'active'" class="chip" :class="t.status === 'paused' ? 'bad' : 'warn'">
              {{ t.status }}
            </span>
            <br />
            <span class="muted mono">{{ t.slug }}</span>
          </td>
          <td class="num">{{ t.leads }}</td>
          <td class="num" :class="{ muted: delta(t) === 0 }">
            {{ delta(t) > 0 ? '+' : '' }}{{ delta(t) }}
          </td>
          <td class="num">{{ t.answered }}</td>
          <td class="num">
            <span v-if="t.blocked > 0" class="chip bad">{{ t.blocked }}</span>
            <span v-else class="muted">0</span>
          </td>
          <td class="num">
            <span v-if="t.sent === 0" class="muted">—</span>
            <span v-else :class="t.bounceRate >= 0.05 ? 'chip bad' : ''">
              {{ (t.bounceRate * 100).toFixed(1) }}%
            </span>
          </td>
          <td class="num">
            <span v-if="t.failedJobs > 0" class="chip bad">{{ t.failedJobs }}</span>
            <span v-else class="muted">0</span>
          </td>
          <td class="small">{{ ago(t.lastLeadAt) }}</td>
          <td class="small">
            <span v-for="g in gaps(t)" :key="g" class="chip warn" style="margin-right: 4px">
              {{ g }}
            </span>
            <span v-if="gaps(t).length === 0" class="chip ok">ready</span>
          </td>
        </tr>
        <tr v-if="!loading && tenants.length === 0">
          <td colspan="9" class="muted">
            No clients yet. <code>pnpm onboard &lt;domain&gt;</code> creates one from their site.
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
