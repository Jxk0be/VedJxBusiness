<script setup lang="ts">
/**
 * The default view: what needs doing, in one sentence and then in rows.
 *
 * Every row here is one tap from done. If marking a lead won takes a form it
 * does not get marked, and attributed revenue — the number the renewal
 * conversation rests on — quietly rots.
 */
import { computed, ref } from 'vue';
import { api, ago, inWords, money, telHref, type ActionLead, type ActionQuote } from '../api';

const props = defineProps<{
  queue: { leads: ActionLead[]; quotes: ActionQuote[] };
  canSeeMoney: boolean;
}>();
const emit = defineEmits<{ open: [id: string]; changed: [message: string] }>();

const busy = ref<string | null>(null);

const headline = computed(() => {
  const leads = props.queue.leads.length;
  const quotes = props.queue.quotes.length;
  if (leads === 0 && quotes === 0) return null;

  const parts: string[] = [];
  if (leads > 0) parts.push(`${leads} ${leads === 1 ? 'lead needs' : 'leads need'} a callback`);
  if (quotes > 0) {
    parts.push(`${quotes} ${quotes === 1 ? 'estimate goes' : 'estimates go'} cold this week`);
  }
  return `${parts.join(', ')}.`;
});

async function markLead(id: string, status: 'contacted' | 'won' | 'lost') {
  busy.value = id;
  try {
    await api.setLeadStatus(id, status);
    emit(
      'changed',
      status === 'won' ? 'Marked won.' : status === 'lost' ? 'Marked lost.' : 'Marked contacted.',
    );
  } finally {
    busy.value = null;
  }
}

async function markQuote(id: string, status: 'won' | 'lost') {
  busy.value = id;
  try {
    await api.setQuoteStatus(id, status);
    emit('changed', status === 'won' ? 'Marked won. Chasing stopped.' : 'Marked lost.');
  } finally {
    busy.value = null;
  }
}

async function stopChasing(id: string) {
  busy.value = id;
  try {
    await api.followUps(id, 'stop');
    emit('changed', 'We will stop chasing that one.');
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <section>
    <p
      v-if="headline"
      style="font-size: 19px; font-weight: 650; line-height: 1.35; margin: 16px 2px 12px"
    >
      {{ headline }}
    </p>

    <!-- The empty state says one thing and shows nothing else. -->
    <div v-else class="card">
      <div class="empty">
        <strong>You're all caught up</strong>
        Nothing is waiting on you.
      </div>
    </div>

    <!-- ---------------- leads ---------------- -->
    <div v-if="queue.leads.length" class="card">
      <template v-for="lead in queue.leads" :key="lead.id">
        <div class="row" @click="emit('open', lead.id)">
          <div class="grow">
            <div class="name">
              {{ lead.name || 'Website enquiry' }}
              <span v-if="lead.urgency === 'emergency'" class="tag hot">emergency</span>
              <span v-else-if="lead.afterHours" class="tag warm">after hours</span>
            </div>
            <div class="meta">
              {{ lead.serviceType || 'New enquiry' }} · {{ ago(lead.receivedAt) }}
            </div>
            <div class="meta tight">
              {{ lead.replied ? 'We already replied' : 'Not replied yet' }}
            </div>
          </div>
        </div>
        <div class="acts">
          <a v-if="telHref(lead.phone)" class="act call" :href="telHref(lead.phone)!">Call</a>
          <button class="act" :disabled="busy === lead.id" @click="markLead(lead.id, 'contacted')">
            Contacted
          </button>
          <button class="act won" :disabled="busy === lead.id" @click="markLead(lead.id, 'won')">
            Won
          </button>
          <button class="act lost" :disabled="busy === lead.id" @click="markLead(lead.id, 'lost')">
            Lost
          </button>
        </div>
      </template>
    </div>

    <!-- ---------------- estimates about to go quiet ---------------- -->
    <div v-if="queue.quotes.length" class="card">
      <template v-for="quote in queue.quotes" :key="quote.id">
        <div class="row">
          <div class="grow">
            <div class="name">
              {{ quote.customerName || 'Estimate' }}
              <span v-if="canSeeMoney && quote.amountCents" class="tag">
                {{ money(quote.amountCents) }}
              </span>
            </div>
            <div class="meta">
              {{ quote.service || 'Estimate' }} · sent {{ quote.daysSince }}
              {{ quote.daysSince === 1 ? 'day' : 'days' }} ago
            </div>
            <div class="meta tight">
              <template v-if="quote.chaseFinished">
                No reply yet · we have finished chasing
              </template>
              <template v-else>
                No reply yet · next nudge {{ inWords(quote.nextAt) }}
              </template>
            </div>
          </div>
        </div>
        <div class="acts">
          <button class="act won" :disabled="busy === quote.id" @click="markQuote(quote.id, 'won')">
            Won
          </button>
          <button
            class="act lost"
            :disabled="busy === quote.id"
            @click="markQuote(quote.id, 'lost')"
          >
            Lost
          </button>
          <button
            v-if="!quote.chaseFinished"
            class="act"
            :disabled="busy === quote.id"
            @click="stopChasing(quote.id)"
          >
            Stop chasing
          </button>
        </div>
      </template>
    </div>
  </section>
</template>
