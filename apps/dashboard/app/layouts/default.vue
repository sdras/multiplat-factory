<script setup lang="ts">
const route = useRoute()
const review = useProjectReview()
let reviewPoll: ReturnType<typeof setInterval> | undefined
watch(
  () => route.fullPath,
  () => {
    const id = typeof route.params.id === 'string' ? route.params.id : ''
    if (review.runId.value !== id) {
      review.state.value = undefined
      review.designOpen.value = false
      review.designId.value = ''
    }
    review.runId.value = id
    const last = route.path.split('/').pop()
    review.context.value = {
      page:
        last === 'plan'
          ? 'plan'
          : last === 'tests'
            ? 'tests'
            : last === 'release'
              ? 'release'
              : 'project',
      feedbackIds: review.context.value.feedbackIds,
    }
    if (id) void review.refresh()
  },
  { immediate: true },
)
onMounted(() => {
  reviewPoll = setInterval(() => {
    if (review.open.value) void review.refresh()
  }, 4000)
})
onUnmounted(() => clearInterval(reviewPoll))
const { style, isBoard } = useDashboardStyle()
const { theme } = useBoardTheme()
const project = useBoardProject()
const { ok, checked } = useHealth()
const host = ref('')
onMounted(() => (host.value = window.location.host))
useHead(() => ({
  htmlAttrs: {
    'data-dashboard-style': style.value,
    'data-theme': isBoard.value ? theme.value : undefined,
  },
  meta: [
    {
      name: 'color-scheme',
      content: !isBoard.value ? 'dark' : theme.value,
    },
    {
      name: 'theme-color',
      content: !isBoard.value ? '#1a1917' : theme.value === 'dark' ? '#1c1b19' : '#eef0f3',
    },
  ],
}))
const runId = computed(() =>
  typeof route.params.id === 'string'
    ? route.params.id
    : typeof route.query.from === 'string'
      ? route.query.from
      : undefined,
)
const section = computed(() =>
  route.path === '/runs/new' ? 'new' : route.path.endsWith('/doctor') ? 'doctor' : 'runs',
)
const doctorLink = computed(() => {
  if (!runId.value) return '/doctor'
  const last = route.path === '/runs/new' ? 'new' : route.path.split('/').pop()
  return {
    path: `/runs/${runId.value}/doctor`,
    query: { returnTo: section.value === 'doctor' ? route.query.returnTo : last },
  }
})
const runLinks = computed(() =>
  runId.value
    ? [
        [`/runs/${runId.value}`, 'Build progress'],
        [`/runs/${runId.value}/plan`, 'Plan'],
        [`/runs/${runId.value}/tests`, 'Tests & previews'],
        [`/runs/${runId.value}/release`, 'Release checklist'],
        [`/runs/new?from=${runId.value}`, 'Next version'],
      ]
    : [],
)
function isRunLinkCurrent(target: string): boolean {
  if (target.startsWith('/runs/new?')) {
    return route.path === '/runs/new' && route.query.from === runId.value
  }
  if (route.path === target) return true
  if (
    target.endsWith('/plan') &&
    (route.path === `/runs/${runId.value}/spec` || route.path === `/runs/${runId.value}/core`)
  ) {
    return true
  }
  if (target.endsWith('/tests') && route.path === `/runs/${runId.value}/critic`) {
    return true
  }
  return false
}
const detailHero = computed(() => {
  if (!runId.value) return undefined
  const last = route.path.split('/').pop()
  return (
    {
      plan: ['Build plan', 'Review how each version will be built.', 'plan'],
      spec: [
        'App specification',
        'The screens, features, and behavior identified in your source app.',
        'plan',
      ],
      critic: [
        'Quality review',
        'Issues and differences found during review, including anything that needs your attention.',
        'tests',
      ],
      core: [
        'Shared app logic',
        'Logic used across platforms, with tests to check that it produces the same results.',
        'plan',
      ],
    } as Record<string, string[]>
  )[last ?? '']
})
</script>
<template>
  <div
    class="shell"
    :class="{
      'release-board': isBoard,
      'with-project-chat': review.open.value && review.runId.value,
    }"
  >
    <header class="topbar">
      <NuxtLink to="/" class="brand" aria-label="Multiplat Factory, projects"
        ><AppMark /><span class="lbl brand-name">Multiplat Factory</span></NuxtLink
      >
      <nav v-if="!isBoard" class="nav" aria-label="Sections">
        <NuxtLink
          to="/"
          :class="{ on: section === 'runs' }"
          :aria-current="section === 'runs' ? 'page' : undefined"
          >Runs</NuxtLink
        ><NuxtLink
          to="/runs/new"
          :class="{ on: section === 'new' }"
          :aria-current="section === 'new' ? 'page' : undefined"
          >New run</NuxtLink
        ><NuxtLink
          :to="doctorLink"
          :class="{ on: section === 'doctor' }"
          :aria-current="section === 'doctor' ? 'page' : undefined"
          >Doctor</NuxtLink
        >
      </nav>
      <div class="topbar-status" role="status" aria-live="polite">
        <span
          class="lamp"
          :class="ok ? 'st-succeeded' : checked ? 'st-failed' : 'st-pending'"
        /><span class="lbl">{{ ok ? 'Live' : checked ? 'Offline' : 'Checking' }}</span
        ><span v-if="!isBoard" class="mono muted small">{{ host }}</span>
      </div>
      <button
        v-if="review.runId.value"
        class="btn chat-launcher"
        :aria-expanded="review.open.value"
        aria-controls="project-chat"
        @click="review.open.value = !review.open.value"
      >
        Chat
      </button>
      <DashboardStyleSwitcher />
    </header>
    <nav v-if="isBoard" class="board-nav" aria-label="Workspace">
      <NuxtLink to="/" :aria-current="route.path === '/' ? 'page' : undefined">Projects</NuxtLink>
      <NuxtLink
        to="/runs/new"
        :aria-current="route.path === '/runs/new' && !route.query.from ? 'page' : undefined"
        >New project</NuxtLink
      >
      <span
        v-if="runId && project.id === runId && project.name"
        class="board-nav-project"
        :title="project.name"
        ><span class="status" :class="`st-${project.status}`"
          ><span class="lamp" :class="{ live: isLive(project.status) }" /></span
        ><span>{{ project.name }}</span></span
      >
      <NuxtLink
        v-for="[path, label] in runLinks"
        :key="path"
        :to="path!"
        :aria-current="isRunLinkCurrent(path!) ? 'page' : undefined"
        >{{ label }}</NuxtLink
      >
      <NuxtLink
        :to="doctorLink"
        :aria-current="section === 'doctor' ? 'page' : undefined"
        class="board-readiness"
        >Doctor</NuxtLink
      >
      <BoardThemeToggle />
    </nav>
    <main>
      <BoardHero
        v-if="isBoard && detailHero"
        :title="detailHero[0]!"
        :description="detailHero[1]"
        :art="detailHero[2]"
      /><slot />
    </main>
    <ProjectChat v-if="review.runId.value" />
    <DesignReview v-if="review.runId.value && review.designOpen.value" :key="review.runId.value" />
  </div>
</template>
