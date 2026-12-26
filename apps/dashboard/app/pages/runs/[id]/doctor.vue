<script setup lang="ts">
definePageMeta({ key: (route) => route.path })
const route = useRoute()
const base = computed(() => `/runs/${String(route.params.id)}`)
const returnTo = computed(() => {
  const section = typeof route.query.returnTo === 'string' ? route.query.returnTo : ''
  if (section === 'new') return `/runs/new?from=${String(route.params.id)}`
  return ['plan', 'tests', 'release', 'spec', 'critic', 'core'].includes(section)
    ? `${base.value}/${section}`
    : base.value
})
</script>

<template>
  <div>
    <NuxtLink :to="returnTo" class="inline small">Back to project</NuxtLink>
    <DoctorView />
  </div>
</template>
