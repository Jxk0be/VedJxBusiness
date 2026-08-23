<script setup lang="ts">
/**
 * Jobs that gave up.
 *
 * A failed answer_lead is a customer who got nothing. The worker retries five
 * times with backoff before landing here, so anything on this screen needs a
 * person: fix the cause, then retry the row.
 */
import { onMounted, ref } from 'vue';
import { api, ago, type FailedJob } from '../api';
import { usePolling } from '../poll';

const jobs = ref<FailedJob[]>([]);
const error = ref('');
const busy = ref('');

async function load() {
  error.value = '';
  try {
    jobs.value = (await api.failedJobs()).jobs;
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  }
}
onMounted(load);
usePolling(load);

async function retry(id: string) {
  busy.value = id;
  try {
    await api.retryJob(id);
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = '';
  }
}
</script>

<template>
  <div class="spread" style="margin-bottom: 12px">
    <span class="muted small">{{ jobs.length }} failed job(s)</span>
    <button class="act" @click="load">Refresh</button>
  </div>

  <p v-if="error" class="err">{{ error }}</p>

  <div class="card">
    <table>
      <thead>
        <tr>
          <th>Client</th>
          <th>Type</th>
          <th class="num">Attempts</th>
          <th>Failed</th>
          <th>Error</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="j in jobs" :key="j.id">
          <td class="small">{{ j.tenant_name }}</td>
          <td class="mono small">{{ j.type }}</td>
          <td class="num">{{ j.attempts }}</td>
          <td class="small">{{ ago(j.updated_at) }}</td>
          <td class="small" style="color: var(--bad); max-width: 460px">{{ j.last_error }}</td>
          <td>
            <button class="act" :disabled="busy === j.id" @click="retry(j.id)">Retry</button>
          </td>
        </tr>
        <tr v-if="jobs.length === 0">
          <td colspan="6" class="muted">Nothing has failed. Good.</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
