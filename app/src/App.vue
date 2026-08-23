<script setup lang="ts">
/**
 * The owner's dashboard. One screen, top to bottom, no navigation.
 *
 * Order is the whole design: what needs doing, then the leads, then the
 * estimates, then the number, then settings collapsed at the bottom. A
 * sidebar with eight sections would be the wrong thing built well.
 *
 * "Realtime" here is a poll every 30 seconds while the tab is actually
 * visible. The guide says Supabase realtime, which needs the anon key in the
 * browser and a second RLS mechanism keyed on a JWT; a websocket for a screen
 * that gets opened once a week is a lot of machinery to keep alive for a badge
 * that says a lead came in. The badge is the same either way.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, signedOut, type Me, type Summary } from './api';
import SignIn from './components/SignIn.vue';
import ActionQueue from './components/ActionQueue.vue';
import LeadsSection from './components/LeadsSection.vue';
import QuotesSection from './components/QuotesSection.vue';
import TheNumber from './components/TheNumber.vue';
import SettingsSection from './components/SettingsSection.vue';
import LeadSheet from './components/LeadSheet.vue';

const me = ref<Me | null>(null);
const summary = ref<Summary | null>(null);
const loading = ref(true);
const toast = ref('');
const openLeadId = ref<string | null>(null);
const freshLeads = ref(0);
const leadList = ref<{ reload: () => Promise<void> } | null>(null);
const quoteList = ref<{ reload: () => Promise<void> } | null>(null);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function say(message: string) {
  toast.value = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = '';
  }, 2600);
}

async function loadMe() {
  try {
    me.value = await api.me();
    applyBrand();
  } catch {
    me.value = null;
  } finally {
    loading.value = false;
  }
}

/** Their colours, from business_profiles, so this feels like their software. */
function applyBrand() {
  const colour = me.value?.business.brandColor;
  if (!colour || !/^#[0-9a-f]{6}$/i.test(colour)) return;
  document.documentElement.style.setProperty('--brand', colour);
  // Dark brand colours need white text, light ones need black, and a client
  // whose brand is a bright yellow is not hypothetical.
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16));
  const luminance = (0.299 * (r ?? 0) + 0.587 * (g ?? 0) + 0.114 * (b ?? 0)) / 255;
  document.documentElement.style.setProperty(
    '--brand-ink',
    luminance > 0.68 ? '#14181c' : '#ffffff',
  );
}

async function refresh(quiet = false) {
  try {
    const next = await api.summary();
    // A subtle badge, not a popup: something arriving must never move the
    // thing under a thumb that is already going somewhere.
    if (quiet && summary.value) {
      const before = new Set(summary.value.queue.leads.map((l) => l.id));
      const added = next.queue.leads.filter((l) => !before.has(l.id)).length;
      if (added > 0) freshLeads.value += added;
    }
    summary.value = next;
  } catch {
    // Offline in a truck is normal. The last view stays on screen.
  }
}

/** Anything that changes state reloads the queue; it is the source of truth. */
async function changed(message: string) {
  say(message);
  await Promise.all([refresh(), leadList.value?.reload(), quoteList.value?.reload()]);
}

let timer: ReturnType<typeof setInterval> | undefined;
function startPolling() {
  stopPolling();
  timer = setInterval(() => {
    if (document.visibilityState === 'visible') void refresh(true);
  }, 30_000);
}
function stopPolling() {
  if (timer) clearInterval(timer);
  timer = undefined;
}

function onVisible() {
  if (document.visibilityState === 'visible') void refresh(true);
}

onMounted(async () => {
  await loadMe();
  if (me.value) {
    await refresh();
    api.view('queue');
    startPolling();
    document.addEventListener('visibilitychange', onVisible);
  }
});

onUnmounted(() => {
  stopPolling();
  document.removeEventListener('visibilitychange', onVisible);
});

// A session that expires mid-use drops back to the sign-in box rather than
// leaving a screen of stale numbers that no longer refresh.
watch(signedOut, (gone) => {
  if (gone) {
    me.value = null;
    stopPolling();
  }
});

const greeting = computed(() => me.value?.business.name ?? 'Your leads');

async function signOut() {
  await api.logout().catch(() => {});
  me.value = null;
  signedOut.value = true;
}

function clearFresh() {
  freshLeads.value = 0;
  void refresh();
}
</script>

<template>
  <div v-if="loading" class="gate"><p>One moment…</p></div>

  <SignIn v-else-if="!me" @sent="say($event)" />

  <template v-else>
    <header class="top">
      <img v-if="me.business.logoUrl" :src="me.business.logoUrl" :alt="me.business.name" />
      <h1 v-else>{{ greeting }}</h1>
      <button
        class="who"
        style="background: none; border: 0; cursor: pointer"
        @click="signOut"
      >
        Sign out
      </button>
    </header>

    <div class="shell">
      <p v-if="freshLeads > 0" style="margin: 12px 0 0">
        <button class="new-badge" style="border: 0; cursor: pointer" @click="clearFresh">
          {{ freshLeads }} new {{ freshLeads === 1 ? 'lead' : 'leads' }} — tap to load
        </button>
      </p>

      <ActionQueue
        v-if="summary"
        :queue="summary.queue"
        :can-see-money="me.canSeeMoney"
        @open="openLeadId = $event"
        @changed="changed"
      />

      <LeadsSection
        ref="leadList"
        :can-see-money="me.canSeeMoney"
        @open="openLeadId = $event"
      />

      <QuotesSection ref="quoteList" :can-see-money="me.canSeeMoney" @changed="changed" />

      <TheNumber v-if="summary" :stats="summary.stats" :can-see-money="me.canSeeMoney" />

      <SettingsSection :role="me.user.role" @saved="say($event)" />

      <p style="text-align: center; color: var(--ink-soft); font-size: 13px; margin-top: 22px">
        Signed in as {{ me.user.email }}
      </p>
    </div>

    <LeadSheet
      v-if="openLeadId"
      :id="openLeadId"
      :can-see-money="me.canSeeMoney"
      @close="openLeadId = null"
      @changed="changed"
    />

    <div v-if="toast" class="toast">{{ toast }}</div>
  </template>
</template>
