<script setup lang="ts">
/**
 * One lead, everything about it, and the buttons that change its state.
 *
 * The thread is here because a customer who wrote back is the most important
 * thing that can happen to a lead, and the intake answers and photographs are
 * here because they are what somebody typed at 9pm about the inside of their
 * house — the difference between arriving ready and arriving to look.
 */
import { onMounted, ref } from 'vue';
import { api, ago, money, telHref, type LeadDetail } from '../api';

const props = defineProps<{ id: string; canSeeMoney: boolean }>();
const emit = defineEmits<{ close: []; changed: [message: string] }>();

const detail = ref<LeadDetail | null>(null);
const busy = ref(false);
const askValue = ref(false);
const value = ref('');

async function load() {
  detail.value = await api.lead(props.id);
}
onMounted(load);

async function mark(status: 'contacted' | 'won' | 'lost') {
  busy.value = true;
  try {
    await api.setLeadStatus(props.id, status);
    // Won is the only one that asks a follow-up question, and it is optional:
    // the outcome is already recorded whether or not they type a number.
    if (status === 'won' && props.canSeeMoney) {
      askValue.value = true;
      await load();
    } else {
      emit('changed', status === 'lost' ? 'Marked lost.' : 'Marked contacted.');
      emit('close');
    }
  } finally {
    busy.value = false;
  }
}

async function saveValue() {
  const dollars = Number(value.value.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(dollars) || dollars <= 0) {
    emit('changed', 'Marked won.');
    emit('close');
    return;
  }
  busy.value = true;
  try {
    await api.setLeadStatus(props.id, 'won', Math.round(dollars * 100));
    emit('changed', 'Saved. It is in your running total now.');
    emit('close');
  } finally {
    busy.value = false;
  }
}

const equipmentLine = (eq: LeadDetail['lead']['equipment']) =>
  !eq ? '' : [eq.make, eq.model, eq.age].filter(Boolean).join(' · ');
</script>

<template>
  <div class="scrim" @click.self="emit('close')">
    <div class="sheet">
      <header>
        <h3>{{ detail?.lead.name || 'Website enquiry' }}</h3>
        <button @click="emit('close')">Close</button>
      </header>

      <p v-if="!detail" class="empty">Loading…</p>

      <template v-else>
        <p class="meta" style="color: var(--ink-soft); margin: 10px 0">
          {{ detail.lead.service_type || 'New enquiry' }} · {{ ago(detail.lead.received_at) }}
          <span v-if="detail.lead.urgency === 'emergency'" class="tag hot">emergency</span>
          <span v-else-if="detail.lead.after_hours" class="tag warm">after hours</span>
        </p>

        <!-- Actions first: this sheet exists to be acted on. -->
        <div class="acts" style="padding-left: 0; padding-right: 0">
          <a v-if="telHref(detail.lead.phone)" class="act call" :href="telHref(detail.lead.phone)!">
            Call {{ detail.lead.phone }}
          </a>
        </div>

        <template v-if="askValue">
          <p style="font-weight: 650; margin: 14px 0 6px">What was the job worth?</p>
          <p style="color: var(--ink-soft); font-size: 14px; margin: 0 0 8px">
            Optional. Only what you enter here counts toward your total.
          </p>
          <input
            v-model="value"
            type="text"
            inputmode="decimal"
            placeholder="8,450"
            @keyup.enter="saveValue"
          />
          <div class="acts" style="padding-left: 0; padding-right: 0">
            <button class="act call" :disabled="busy" @click="saveValue">Save</button>
            <button class="act" @click="emit('close')">Skip</button>
          </div>
        </template>

        <div v-else class="acts" style="padding-left: 0; padding-right: 0">
          <button class="act" :disabled="busy" @click="mark('contacted')">Contacted</button>
          <button class="act won" :disabled="busy" @click="mark('won')">Won</button>
          <button class="act lost" :disabled="busy" @click="mark('lost')">Lost</button>
        </div>

        <!-- What they sent -->
        <h2 style="margin-top: 18px">Their message</h2>
        <div class="bubble them">{{ detail.lead.message || '(no message)' }}</div>
        <p style="color: var(--ink-soft); font-size: 14px">
          {{ detail.lead.email }}<template v-if="detail.lead.phone"> · {{ detail.lead.phone }}</template>
        </p>

        <!-- What the after-hours page collected -->
        <template
          v-if="
            detail.lead.service_address ||
            detail.lead.intake_notes ||
            detail.lead.callback_window ||
            detail.photos.length
          "
        >
          <h2 style="margin-top: 18px">What they told us</h2>
          <p v-if="detail.lead.service_address" style="margin: 4px 0">
            <strong>Address:</strong> {{ detail.lead.service_address }}
          </p>
          <p v-if="equipmentLine(detail.lead.equipment)" style="margin: 4px 0">
            <strong>Equipment:</strong> {{ equipmentLine(detail.lead.equipment) }}
          </p>
          <p v-if="detail.lead.callback_window" style="margin: 4px 0">
            <strong>Best time:</strong> {{ detail.lead.callback_window }}
          </p>
          <p v-if="detail.lead.intake_notes" style="margin: 4px 0">
            {{ detail.lead.intake_notes }}
          </p>
          <div v-if="detail.photos.length" class="shots">
            <a
              v-for="photo in detail.photos"
              :key="photo.path"
              :href="photo.url ?? undefined"
              target="_blank"
              rel="noreferrer"
            >
              <img v-if="photo.url" :src="photo.url" alt="Photo from the customer" />
            </a>
          </div>
        </template>

        <!-- The conversation -->
        <h2 style="margin-top: 18px">The conversation</h2>
        <p v-if="detail.thread.length === 0" style="color: var(--ink-soft)">
          Nothing sent yet.
        </p>
        <div
          v-for="message in detail.thread"
          :key="message.id"
          class="bubble"
          :class="message.direction === 'inbound' ? 'them' : 'us'"
        >
          <div class="who">
            {{ message.direction === 'inbound' ? 'Them' : 'Us' }} · {{ ago(message.createdAt) }}
          </div>
          {{ message.body }}
        </div>

        <p
          v-if="canSeeMoney && detail.lead.est_value_cents"
          style="margin-top: 16px; font-weight: 650"
        >
          Job value: {{ money(detail.lead.est_value_cents) }}
        </p>
      </template>
    </div>
  </div>
</template>
