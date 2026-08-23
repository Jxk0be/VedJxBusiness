<script setup lang="ts">
/**
 * Every estimate that has been BCC'd in, and what is being done about it.
 *
 * "No reply yet" is deliberately the loudest thing in each row — that column
 * is the one that makes them money, and it is the reason the follow-up feature
 * is worth paying for.
 */
import { onMounted, ref } from 'vue';
import { api, inWords, money, type QuoteRow } from '../api';

defineProps<{ canSeeMoney: boolean }>();
const emit = defineEmits<{ changed: [message: string] }>();

const quotes = ref<QuoteRow[]>([]);
const loading = ref(true);
const busy = ref<string | null>(null);
const showAll = ref(false);

async function load() {
  loading.value = true;
  try {
    quotes.value = (await api.quotes()).quotes;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load();
  api.view('quotes');
});

defineExpose({ reload: load });

async function mark(id: string, status: 'won' | 'lost') {
  busy.value = id;
  try {
    await api.setQuoteStatus(id, status);
    emit('changed', status === 'won' ? 'Marked won. Chasing stopped.' : 'Marked lost.');
    await load();
  } finally {
    busy.value = null;
  }
}

async function act(id: string, action: 'stop' | 'send-next') {
  busy.value = id;
  try {
    await api.followUps(id, action);
    emit('changed', action === 'stop' ? 'Stopped chasing.' : 'Next nudge goes out shortly.');
    await load();
  } finally {
    busy.value = null;
  }
}

const visible = (rows: QuoteRow[]) => (showAll.value ? rows : rows.slice(0, 6));
</script>

<template>
  <section v-if="loading || quotes.length">
    <h2>Estimates</h2>

    <div class="card">
      <div v-if="loading && quotes.length === 0" class="empty">Loading…</div>

      <template v-for="quote in visible(quotes)" :key="quote.id">
        <div class="row">
          <div class="grow">
            <div class="name">
              {{ quote.customerName || 'Estimate' }}
              <span v-if="canSeeMoney && quote.amountCents" class="tag">
                {{ money(quote.amountCents) }}
              </span>
              <span v-if="quote.status === 'won'" class="tag ok">won</span>
              <span v-else-if="quote.status === 'lost'" class="tag">lost</span>
              <span v-if="quote.needsReview" class="tag warm">check this one</span>
            </div>
            <div class="meta">
              {{ quote.service || 'Estimate' }} · sent {{ quote.daysSince }}
              {{ quote.daysSince === 1 ? 'day' : 'days' }} ago
            </div>
            <div class="meta tight">
              <template v-if="quote.replied">They replied</template>
              <template v-else-if="quote.status !== 'open'">
                {{ quote.stepsSent }} {{ quote.stepsSent === 1 ? 'nudge' : 'nudges' }} sent
              </template>
              <template v-else>
                <strong>No reply yet</strong> ·
                <template v-if="quote.stepsPending > 0">
                  next nudge {{ inWords(quote.nextAt) }}
                </template>
                <template v-else>we have finished chasing</template>
              </template>
            </div>
          </div>
        </div>

        <div v-if="quote.status === 'open'" class="acts">
          <button class="act won" :disabled="busy === quote.id" @click="mark(quote.id, 'won')">
            Won
          </button>
          <button class="act lost" :disabled="busy === quote.id" @click="mark(quote.id, 'lost')">
            Lost
          </button>
          <button
            v-if="quote.stepsPending > 0"
            class="act"
            :disabled="busy === quote.id"
            @click="act(quote.id, 'send-next')"
          >
            Nudge now
          </button>
          <button
            v-if="quote.stepsPending > 0"
            class="act"
            :disabled="busy === quote.id"
            @click="act(quote.id, 'stop')"
          >
            Stop
          </button>
        </div>
      </template>
    </div>

    <p v-if="quotes.length > 6" style="text-align: center; margin-top: 10px">
      <button
        class="act"
        style="display: inline-flex; width: auto"
        @click="showAll = !showAll"
      >
        {{ showAll ? 'Show fewer' : `Show all ${quotes.length}` }}
      </button>
    </p>
  </section>
</template>
