<script setup lang="ts">
/**
 * Reviewing what the crawler thinks a business is, next to the pages it read.
 *
 * The layout is the point. Every field here was inferred from prose on the
 * right-hand side, and the only useful question while reviewing one is "where
 * did it get that" — so the source pages sit beside the form rather than
 * behind a link.
 *
 * Lists are edited as one-per-line textareas. A tag widget would be nicer and
 * slower to use; this is a screen you touch once per client.
 */
import { computed, reactive, ref, watch } from 'vue';
import { api, type Draft, type ProfileDraft } from '../api';

const props = defineProps<{ draft: Draft }>();
const emit = defineEmits<{ approved: [] }>();

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

/** Working copy. Nothing is sent until Save or Approve. */
const form = reactive<ProfileDraft>(structuredClone(props.draft.profile));
const lists = reactive({
  services: '',
  towns: '',
  emergency: '',
});

function reset() {
  Object.assign(form, structuredClone(props.draft.profile));
  lists.services = form.services.join('\n');
  lists.towns = form.service_area.towns.join('\n');
  lists.emergency = form.emergency_criteria.join('\n');
}
reset();
// Keyed on the draft's id, not the object.
//
// The parent polls now, so `props.draft` gets a fresh object identity every
// minute with identical contents. Watching the object would reset the form
// under someone half way through reviewing a thirty-page crawl.
watch(() => props.draft.id, reset);

const split = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

function collect(): ProfileDraft {
  const hours: ProfileDraft['business_hours'] = {};
  for (const day of DAYS) hours[day] = form.business_hours[day] ?? null;

  return {
    ...form,
    services: split(lists.services),
    emergency_criteria: split(lists.emergency),
    service_area: { ...form.service_area, towns: split(lists.towns) },
    business_hours: hours,
  };
}

/** Editing one half of a day's hours, without a non-null assertion in HTML. */
function setTime(day: string, field: 'open' | 'close', value: string) {
  const current = form.business_hours[day];
  if (current) current[field] = value;
}

const busy = ref('');
const error = ref('');
const saved = ref('');

async function save() {
  busy.value = 'save';
  error.value = '';
  saved.value = '';
  try {
    await api.saveDraft(props.draft.id, collect());
    saved.value = 'Saved. Still a draft — nothing live has changed.';
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = '';
  }
}

async function approve() {
  busy.value = 'approve';
  error.value = '';
  saved.value = '';
  try {
    await api.approveDraft(props.draft.id, collect());
    emit('approved');
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    busy.value = '';
  }
}

/** A day with no hours is a closed day; the checkbox is what says so. */
function setOpen(day: string, open: boolean) {
  form.business_hours[day] = open ? { open: '08:00', close: '17:00' } : null;
}

const noHours = computed(() =>
  DAYS.every((day) => !form.business_hours[day]),
);
</script>

<template>
  <div class="card">
    <div class="spread">
      <h3 style="margin: 0">
        Crawled profile — read from {{ draft.pagesCrawled }} page(s) of {{ draft.sourceDomain }}
      </h3>
      <span class="chip warn">not live until approved</span>
    </div>

    <p v-if="error" class="err" style="margin-top: 10px">{{ error }}</p>
    <p v-if="saved" class="small" style="color: var(--ok)">{{ saved }}</p>

    <div class="note" style="margin-top: 10px" v-if="form.unknown_fields.length || draft.modelNotes">
      <p v-if="form.unknown_fields.length" style="margin: 0 0 6px">
        <strong>Could not establish:</strong>
        <span v-for="f in form.unknown_fields" :key="f" class="chip warn" style="margin-left: 4px">
          {{ f }}
        </span>
      </p>
      <p v-if="draft.modelNotes" class="small muted" style="margin: 0">{{ draft.modelNotes }}</p>
    </div>

    <div class="review" style="margin-top: 12px">
      <!-- ---------------------------------------------------------------- -->
      <div>
        <label class="field">
          <span>Business name</span>
          <input type="text" v-model="form.business_name" />
        </label>

        <div class="grid2">
          <label class="field">
            <span>Phone (not stored — check it)</span>
            <input type="text" v-model="form.phone" />
          </label>
          <label class="field">
            <span>Timezone</span>
            <input type="text" v-model="form.timezone" />
          </label>
        </div>

        <label class="field">
          <span>Services — one per line, this list is a hard boundary</span>
          <textarea v-model="lists.services" rows="7"></textarea>
        </label>

        <div class="grid2">
          <label class="field">
            <span>Based in</span>
            <input type="text" v-model="form.service_area.base" />
          </label>
          <label class="field">
            <span>Radius (miles)</span>
            <input type="text" v-model.number="form.service_area.radius_miles" />
          </label>
        </div>

        <label class="field">
          <span>Towns served — one per line</span>
          <textarea v-model="lists.towns" rows="5"></textarea>
        </label>

        <div class="field">
          <span
            style="
              display: block;
              font-size: 10.5px;
              letter-spacing: 0.1em;
              text-transform: uppercase;
              color: var(--steel-600);
              margin-bottom: 3px;
            "
            >Business hours</span
          >
          <p v-if="noHours" class="small" style="color: var(--warn); margin: 0 0 6px">
            No hours were published on the site. Every lead will be treated as arriving during
            business hours until you fill these in.
          </p>
          <div class="hours" v-for="day in DAYS" :key="day" style="margin-bottom: 4px">
            <span class="day">{{ day }}</span>
            <input
              type="text"
              :value="form.business_hours[day]?.open ?? ''"
              :disabled="!form.business_hours[day]"
              @input="setTime(day, 'open', ($event.target as HTMLInputElement).value)"
              placeholder="07:30"
            />
            <input
              type="text"
              :value="form.business_hours[day]?.close ?? ''"
              :disabled="!form.business_hours[day]"
              @input="setTime(day, 'close', ($event.target as HTMLInputElement).value)"
              placeholder="17:00"
            />
            <label class="small muted" style="display: flex; gap: 4px; align-items: center">
              <input
                type="checkbox"
                :checked="Boolean(form.business_hours[day])"
                @change="setOpen(day, ($event.target as HTMLInputElement).checked)"
              />
              open
            </label>
          </div>
        </div>

        <label class="field">
          <span>Tone notes — how they write</span>
          <textarea v-model="form.tone_notes" rows="5"></textarea>
        </label>

        <label class="field">
          <span>Pricing language</span>
          <textarea v-model="form.pricing_language" rows="3"></textarea>
        </label>

        <label class="field">
          <span>Emergency criteria — one per line, each one testable</span>
          <textarea v-model="lists.emergency" rows="6"></textarea>
        </label>

        <div class="field">
          <span
            style="
              display: block;
              font-size: 10.5px;
              letter-spacing: 0.1em;
              text-transform: uppercase;
              color: var(--steel-600);
              margin-bottom: 3px;
            "
            >FAQ</span
          >
          <div v-for="(item, i) in form.faq" :key="i" style="margin-bottom: 8px">
            <input type="text" v-model="item.q" placeholder="Question" />
            <textarea v-model="item.a" rows="2" placeholder="Answer" style="margin-top: 3px"></textarea>
            <button class="act" style="margin-top: 3px" @click="form.faq.splice(i, 1)">
              Remove
            </button>
          </div>
          <button class="act" @click="form.faq.push({ q: '', a: '' })">Add a question</button>
        </div>

        <div class="row" style="margin-top: 14px">
          <button class="act primary" @click="approve" :disabled="busy !== ''">
            {{ busy === 'approve' ? 'Approving…' : 'Approve — make this live' }}
          </button>
          <button class="act" @click="save" :disabled="busy !== ''">Save draft</button>
          <button class="act" @click="reset" :disabled="busy !== ''">Revert</button>
        </div>
      </div>

      <!-- ---------------------------------------------------------------- -->
      <div class="sources">
        <h3>What it read</h3>
        <details v-for="page in draft.sources" :key="page.url" class="source">
          <summary>
            <strong>{{ page.title ?? page.url }}</strong>
            <br />
            <span class="muted mono" style="font-size: 11px">{{ page.url }}</span>
            <span class="muted small"> · {{ page.chars }} chars</span>
          </summary>
          <pre>{{ page.text }}</pre>
        </details>
      </div>
    </div>
  </div>
</template>
