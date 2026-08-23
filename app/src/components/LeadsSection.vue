<script setup lang="ts">
/** Every lead, newest first, filterable. Tapping one opens the sheet. */
import { onMounted, ref, watch } from 'vue';
import { api, ago, money, type LeadRow } from '../api';

defineProps<{ canSeeMoney: boolean }>();
const emit = defineEmits<{ open: [id: string] }>();

const FILTERS = [
  { key: '', label: 'All' },
  { key: 'new', label: 'New' },
  { key: 'contacted', label: 'Contacted' },
  { key: 'won', label: 'Won' },
  { key: 'lost', label: 'Lost' },
] as const;

const filter = ref<string>('');
const leads = ref<LeadRow[]>([]);
const loading = ref(true);

async function load() {
  loading.value = true;
  try {
    leads.value = (await api.leads(filter.value || undefined)).leads;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load();
  api.view('leads');
});
watch(filter, load);

// Reloaded by the parent after a state change, rather than remounted. A
// remount would reset the filter the owner had chosen — mark one lead
// contacted while looking at "New" and the list would jump back to "All".
defineExpose({ reload: load });
</script>

<template>
  <section>
    <h2>Leads</h2>

    <div class="filters">
      <button
        v-for="f in FILTERS"
        :key="f.key"
        :class="{ on: filter === f.key }"
        @click="filter = f.key"
      >
        {{ f.label }}
      </button>
    </div>

    <div class="card">
      <div v-if="loading && leads.length === 0" class="empty">Loading…</div>
      <div v-else-if="leads.length === 0" class="empty">
        <strong>Nothing here yet</strong>
        Leads from your website land in this list within a minute.
      </div>

      <div v-for="lead in leads" :key="lead.id" class="row" @click="emit('open', lead.id)">
        <div class="grow">
          <div class="name">
            {{ lead.name || 'Website enquiry' }}
            <span v-if="lead.urgency === 'emergency'" class="tag hot">emergency</span>
            <span v-else-if="lead.afterHours" class="tag warm">after hours</span>
            <span v-if="lead.status === 'won'" class="tag ok">won</span>
          </div>
          <div class="meta">
            {{ lead.serviceType || 'New enquiry' }} · {{ ago(lead.receivedAt) }}
          </div>
          <div class="meta tight">
            {{ lead.replied ? 'Replied' : 'Not replied' }}
            <template v-if="lead.status !== 'new'"> · {{ lead.status }}</template>
            <template v-if="canSeeMoney && lead.valueCents">
              · {{ money(lead.valueCents) }}
            </template>
            <template v-if="lead.intakeCompleted"> · photos and details</template>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
