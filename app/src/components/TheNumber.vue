<script setup lang="ts">
/**
 * The renewal argument, in one figure.
 *
 * It counts only jobs the owner explicitly marked won, and it says so on the
 * screen. A number that flatters gets checked once, found to be inflated, and
 * then the whole product is the thing that exaggerates. Conservative and
 * boring is the entire point.
 *
 * Staff do not see it: what the business made is not something to leave on a
 * screen when somebody borrows the tablet.
 */
import { computed, onMounted } from 'vue';
import { duration, money, type Stats } from '../api';
import { api } from '../api';

const props = defineProps<{ stats: Stats; canSeeMoney: boolean }>();

onMounted(() => api.view('number'));

const since = computed(() => {
  if (!props.stats.since) return '';
  const date = new Date(props.stats.since);
  return date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
});

const change = computed(() => {
  const { leadsThisMonth: now, leadsLastMonth: before } = props.stats;
  if (before === 0) return null;
  const delta = Math.round(((now - before) / before) * 100);
  if (delta === 0) return 'same as last month';
  return `${delta > 0 ? 'up' : 'down'} ${Math.abs(delta)}% on last month`;
});
</script>

<template>
  <section>
    <h2>Your numbers</h2>

    <div class="number">
      <template v-if="canSeeMoney">
        <div class="big">{{ money(stats.attributedRevenueCents) }}</div>
        <div class="cap">
          in jobs you marked won{{ since ? ` since ${since}` : '' }} ·
          {{ stats.attributedJobs }} {{ stats.attributedJobs === 1 ? 'job' : 'jobs' }}
        </div>
      </template>
      <template v-else>
        <div class="big">{{ stats.leadsThisMonth }}</div>
        <div class="cap">leads this month</div>
      </template>

      <div class="grid">
        <div>
          <b>{{ stats.leadsThisMonth }}</b>
          <span>leads this month</span>
        </div>
        <div>
          <b>{{ duration(stats.medianResponseSeconds) }}</b>
          <span>typical reply time</span>
        </div>
        <div>
          <b>{{ stats.afterHoursCaught }}</b>
          <span>caught after hours</span>
        </div>
      </div>
    </div>

    <p style="color: var(--ink-soft); font-size: 13px; margin: 8px 2px 0">
      <template v-if="change">{{ change[0]!.toUpperCase() + change.slice(1) }}. </template>
      <template v-if="canSeeMoney">
        Only jobs you marked won are counted — nothing here is an estimate.
      </template>
    </p>
  </section>
</template>
