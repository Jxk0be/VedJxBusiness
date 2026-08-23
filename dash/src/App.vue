<script setup lang="ts">
/**
 * The shell: a token box, four views, and a hash router in fifteen lines.
 *
 * No vue-router. There are four screens and one user; a dependency that owns
 * navigation would be more code to read than the code it replaces.
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { token, setToken, clearToken, unauthorized } from './api';
import TenantList from './components/TenantList.vue';
import TenantDetail from './components/TenantDetail.vue';
import LeadsView from './components/LeadsView.vue';
import LeadInspector from './components/LeadInspector.vue';
import FailedJobs from './components/FailedJobs.vue';

const hash = ref(location.hash.slice(1) || '/tenants');
const onHash = () => {
  hash.value = location.hash.slice(1) || '/tenants';
};
onMounted(() => window.addEventListener('hashchange', onHash));
onUnmounted(() => window.removeEventListener('hashchange', onHash));

const parts = computed(() => hash.value.split('/').filter(Boolean));
const view = computed(() => parts.value[0] ?? 'tenants');
const id = computed(() => parts.value[1] ?? null);

const entry = ref('');
const go = (path: string) => {
  location.hash = path;
};
</script>

<template>
  <header class="top">
    <h1>LeadLine ops</h1>
    <nav v-if="token">
      <button :class="{ on: view === 'tenants' }" @click="go('/tenants')">Clients</button>
      <button :class="{ on: view === 'leads' }" @click="go('/leads')">Leads</button>
      <button :class="{ on: view === 'jobs' }" @click="go('/jobs')">Failures</button>
      <button @click="clearToken()">Lock</button>
    </nav>
  </header>

  <main class="wrap">
    <!-- Token gate. Not a login: it is the same shared secret that is in .env. -->
    <div v-if="!token || unauthorized" class="card" style="max-width: 460px">
      <h2>Admin token</h2>
      <p v-if="unauthorized" class="err">That token was rejected.</p>
      <p class="muted small">
        The value of <code>ADMIN_TOKEN</code> in <code>.env</code>. Kept in this browser's
        localStorage.
      </p>
      <form @submit.prevent="setToken(entry)">
        <label class="field">
          <span>Token</span>
          <input v-model="entry" type="password" autocomplete="off" />
        </label>
        <button class="act primary" type="submit">Unlock</button>
      </form>
    </div>

    <template v-else>
      <TenantList v-if="view === 'tenants' && !id" />
      <TenantDetail v-else-if="view === 'tenants' && id" :id="id" />
      <LeadsView v-else-if="view === 'leads' && !id" />
      <LeadInspector v-else-if="view === 'leads' && id" :id="id" />
      <FailedJobs v-else-if="view === 'jobs'" />
      <p v-else class="muted">Nothing here.</p>
    </template>
  </main>
</template>
