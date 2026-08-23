<script setup lang="ts">
/**
 * Collapsed by default, at the bottom, where it belongs.
 *
 * The switches are described in plain English with what turning them off
 * actually means, because "AI replies: off" tells an owner nothing about the
 * customer who fills in the form at nine tonight.
 */
import { ref } from 'vue';
import { api, type Settings } from '../api';

const props = defineProps<{ role: 'owner' | 'staff' }>();
const emit = defineEmits<{ saved: [message: string] }>();

const settings = ref<Settings | null>(null);
const loading = ref(false);
const busy = ref(false);
const emails = ref('');
const services = ref('');
const towns = ref('');

async function open(event: Event) {
  if (!(event.target as HTMLDetailsElement).open || settings.value) return;
  loading.value = true;
  api.view('settings');
  try {
    const loaded = await api.settings();
    settings.value = loaded;
    emails.value = loaded.notificationEmails.join('\n');
    services.value = loaded.services.join('\n');
    towns.value = (loaded.serviceArea.towns ?? []).join('\n');
  } finally {
    loading.value = false;
  }
}

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

async function toggle(field: 'aiRepliesEnabled' | 'followUpsEnabled' | 'afterHoursEnabled', on: boolean) {
  if (!settings.value) return;
  settings.value[field] = on;
  busy.value = true;
  try {
    const res = await api.saveSettings({ [field]: on });
    settings.value = res.settings;
    emit('saved', 'Saved.');
  } finally {
    busy.value = false;
  }
}

async function saveLists() {
  if (!settings.value) return;
  busy.value = true;
  try {
    const res = await api.saveSettings({
      notificationEmails: lines(emails.value),
      services: lines(services.value),
      serviceArea: { base: settings.value.serviceArea.base ?? null, towns: lines(towns.value) },
    });
    settings.value = res.settings;
    emit('saved', 'Saved.');
  } catch (err) {
    emit('saved', err instanceof Error ? err.message : 'Could not save that.');
  } finally {
    busy.value = false;
  }
}

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

async function saveHours() {
  if (!settings.value) return;
  busy.value = true;
  try {
    const res = await api.saveSettings({ businessHours: settings.value.businessHours });
    settings.value = res.settings;
    emit('saved', 'Hours saved.');
  } finally {
    busy.value = false;
  }
}

function setDay(day: string, on: boolean) {
  if (!settings.value) return;
  settings.value.businessHours[day] = on ? { open: '08:00', close: '17:00' } : null;
}
</script>

<template>
  <section>
    <details class="settings card" @toggle="open">
      <summary>Settings</summary>

      <div v-if="loading" class="empty">Loading…</div>

      <template v-else-if="settings">
        <div class="setting">
          <div class="grow">
            <div><strong>Reply to new leads automatically</strong></div>
            <div class="why">
              Off means nobody hears from you until you get to it — we will still email you
              every lead the moment it arrives.
            </div>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="settings.aiRepliesEnabled"
              :disabled="busy || role !== 'owner'"
              @change="toggle('aiRepliesEnabled', ($event.target as HTMLInputElement).checked)"
            />
            <span></span>
          </label>
        </div>

        <div class="setting">
          <div class="grow">
            <div><strong>Follow up on estimates</strong></div>
            <div class="why">
              Off means an estimate you BCC us on is recorded but never chased.
            </div>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="settings.followUpsEnabled"
              :disabled="busy || role !== 'owner'"
              @change="toggle('followUpsEnabled', ($event.target as HTMLInputElement).checked)"
            />
            <span></span>
          </label>
        </div>

        <div class="setting">
          <div class="grow">
            <div><strong>Handle leads outside your hours differently</strong></div>
            <div class="why">
              Off means a nine-at-night enquiry gets the same reply as one at ten in the
              morning, and no intake page.
            </div>
          </div>
          <label class="switch">
            <input
              type="checkbox"
              :checked="settings.afterHoursEnabled"
              :disabled="busy || role !== 'owner'"
              @change="toggle('afterHoursEnabled', ($event.target as HTMLInputElement).checked)"
            />
            <span></span>
          </label>
        </div>

        <template v-if="role === 'owner'">
          <div class="setting" style="display: block">
            <div><strong>Where your leads are emailed</strong></div>
            <div class="why" style="margin-bottom: 6px">One address per line.</div>
            <textarea v-model="emails" rows="3"></textarea>
          </div>

          <div class="setting" style="display: block">
            <div><strong>What you do</strong></div>
            <div class="why" style="margin-bottom: 6px">
              One per line. We never mention work that is not on this list.
            </div>
            <textarea v-model="services" rows="6"></textarea>
          </div>

          <div class="setting" style="display: block">
            <div><strong>Towns you cover</strong></div>
            <div class="why" style="margin-bottom: 6px">One per line.</div>
            <textarea v-model="towns" rows="4"></textarea>
            <button class="act" style="margin-top: 10px" :disabled="busy" @click="saveLists">
              {{ busy ? 'Saving…' : 'Save' }}
            </button>
          </div>

          <div class="setting" style="display: block">
            <div><strong>Your hours</strong></div>
            <div class="why" style="margin-bottom: 8px">
              These decide what counts as after hours.
            </div>
            <div
              v-for="day in DAYS"
              :key="day"
              style="display: flex; gap: 8px; align-items: center; margin-bottom: 6px"
            >
              <span style="width: 42px; text-transform: uppercase; font-size: 13px">{{ day }}</span>
              <label class="switch" style="width: 46px; flex: 0 0 46px; height: 28px">
                <input
                  type="checkbox"
                  :checked="Boolean(settings.businessHours[day])"
                  @change="setDay(day, ($event.target as HTMLInputElement).checked)"
                />
                <span></span>
              </label>
              <template v-if="settings.businessHours[day]">
                <input
                  type="text"
                  style="flex: 1"
                  :value="settings.businessHours[day]?.open"
                  @input="
                    settings.businessHours[day] = {
                      open: ($event.target as HTMLInputElement).value,
                      close: settings.businessHours[day]?.close ?? '17:00',
                    }
                  "
                />
                <input
                  type="text"
                  style="flex: 1"
                  :value="settings.businessHours[day]?.close"
                  @input="
                    settings.businessHours[day] = {
                      open: settings.businessHours[day]?.open ?? '08:00',
                      close: ($event.target as HTMLInputElement).value,
                    }
                  "
                />
              </template>
              <span v-else class="why" style="flex: 1">closed</span>
            </div>
            <button class="act" style="margin-top: 6px" :disabled="busy" @click="saveHours">
              {{ busy ? 'Saving…' : 'Save hours' }}
            </button>
          </div>
        </template>

        <div v-else class="setting">
          <div class="why">Ask the owner to change any of this.</div>
        </div>
      </template>
    </details>
  </section>
</template>
