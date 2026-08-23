<script setup lang="ts">
/**
 * Every lead across every client, newest first.
 *
 * The filter that matters is `blocked`: a guardrail trip means a customer got
 * nothing but a notification to the owner, and each one is either a prompt
 * that needs fixing or a rule doing its job. Reading them is the work.
 */
import { onMounted, ref, watch } from 'vue';
import { api, ago, type LeadRow } from '../api';
import { usePolling } from '../poll';

const leads = ref<LeadRow[]>([]);
const error = ref('');
const loading = ref(false);
const status = ref('');
const aiStatus = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const params: Record<string, string> = { limit: '100' };
    if (status.value) params.status = status.value;
    if (aiStatus.value) params.aiStatus = aiStatus.value;
    leads.value = (await api.leads(params)).leads;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);
usePolling(load);
watch([status, aiStatus], load);

const open = (id: string) => {
  location.hash = `/leads/${id}`;
};

function responseSeconds(lead: LeadRow): number | null {
  if (!lead.firstResponseAt) return null;
  return Math.max(
    0,
    Math.round(
      (new Date(lead.firstResponseAt).getTime() - new Date(lead.receivedAt).getTime()) / 1000,
    ),
  );
}
</script>

<template>
  <div class="spread" style="margin-bottom: 12px">
    <div class="row">
      <select v-model="status" style="width: auto">
        <option value="">any status</option>
        <option>new</option>
        <option>contacted</option>
        <option>won</option>
        <option>lost</option>
        <option>spam</option>
      </select>
      <select v-model="aiStatus" style="width: auto">
        <option value="">any AI outcome</option>
        <option>replied</option>
        <option>notified</option>
        <option>blocked</option>
        <option>disabled</option>
        <option>spam</option>
        <option>pending</option>
      </select>
    </div>
    <button class="act" @click="load" :disabled="loading">Refresh</button>
  </div>

  <p v-if="error" class="err">{{ error }}</p>

  <div class="card">
    <table>
      <thead>
        <tr>
          <th>Received</th>
          <th>Client</th>
          <th>Name</th>
          <th>Service</th>
          <th>Urgency</th>
          <th>AI</th>
          <th>Status</th>
          <th class="num">Answered in</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="l in leads" :key="l.id" class="click" @click="open(l.id)">
          <td class="small">
            {{ ago(l.receivedAt) }}
            <span v-if="l.afterHours" class="chip">after hours</span>
          </td>
          <td class="small">{{ l.tenantName }}</td>
          <td>
            {{ l.name ?? '—' }}<br />
            <span class="muted mono small">{{ l.email ?? '' }}</span>
          </td>
          <td class="small">{{ l.serviceType ?? '—' }}</td>
          <td>
            <span v-if="l.urgency" class="chip" :class="l.urgency === 'emergency' ? 'bad' : ''">
              {{ l.urgency }}
            </span>
          </td>
          <td>
            <span
              class="chip"
              :class="{
                ok: l.aiStatus === 'replied',
                bad: l.aiStatus === 'blocked',
                warn: l.aiStatus === 'notified',
              }"
            >
              {{ l.aiStatus }}
            </span>
          </td>
          <td class="small">{{ l.status }}</td>
          <td class="num small">
            <span v-if="responseSeconds(l) !== null">{{ responseSeconds(l) }}s</span>
            <span v-else class="muted">—</span>
          </td>
        </tr>
        <tr v-if="!loading && leads.length === 0">
          <td colspan="8" class="muted">Nothing matches.</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
