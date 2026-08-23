<script setup lang="ts">
/**
 * There is no password field here and there never will be one.
 *
 * An owner-operator who meets a password will hit the reset flow once and not
 * come back, and a dashboard nobody opens is a subscription cancelled in month
 * seven. The link in their inbox is the credential.
 */
import { onMounted, ref } from 'vue';
import { api } from '../api';

const emit = defineEmits<{ sent: [message: string] }>();

const email = ref('');
const busy = ref(false);
const done = ref(false);
const expired = ref(false);

onMounted(() => {
  // The API redirects here with ?link=expired when a magic link is too old.
  // Landing on "here is the box to send yourself another" beats an error page.
  const reason = new URLSearchParams(location.search).get('link');
  if (reason) {
    expired.value = true;
    history.replaceState(null, '', location.pathname);
  }
});

async function submit() {
  if (!email.value.trim()) return;
  busy.value = true;
  try {
    await api.requestLink(email.value.trim());
    done.value = true;
    emit('sent', 'Check your email.');
  } catch {
    // The endpoint answers the same way whatever happens, so there is nothing
    // useful to show and nothing to leak.
    done.value = true;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="gate">
    <h1>Your leads</h1>

    <template v-if="done">
      <p>
        If that address has access, a link is on its way. It opens straight into your
        dashboard — no password.
      </p>
      <p style="font-size: 14px">Check junk if it is not there in a minute.</p>
    </template>

    <template v-else>
      <p v-if="expired">That link has expired. Send yourself a fresh one.</p>
      <p v-else>Enter your email and we will send you a link. No password.</p>

      <form @submit.prevent="submit">
        <input
          v-model="email"
          type="email"
          inputmode="email"
          autocomplete="email"
          placeholder="you@yourcompany.com"
          required
        />
        <button class="act" type="submit" :disabled="busy">
          {{ busy ? 'Sending…' : 'Email me a link' }}
        </button>
      </form>
    </template>
  </div>
</template>
