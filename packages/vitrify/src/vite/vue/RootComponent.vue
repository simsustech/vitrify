<template>
  <render></render>
</template>
<script setup lang="ts">
import {
  defineProps,
  h,
  onMounted as onMountedVue,
  getCurrentInstance
} from 'vue'
import { hooks } from 'virtual:vitrify-hooks'
import App from 'src/App.vue'
// import 'vitrify.sass'
const instance = getCurrentInstance()
const props = defineProps()

onMountedVue(async () => {
  if (hooks.onAppMounted) {
    // Each hook gets its own turn of the microtask queue, and the Quasar hand-over must not
    // wait for that: `await` here put it behind the paint that hydrates, so `Screen` measured
    // before the client's first render and `QLayout`'s `min-height` disagreed with the server's.
    // Calling without awaiting keeps the hand-over earlier than any awaited sibling.
    const pending = []
    for (let fn of hooks.onAppMounted) {
      const result = fn({ instance })
      pending.push(result)
    }
    await Promise.all(pending)
  }
})

const render = () => h(App, props)
</script>

<style></style>
<style lang="sass"></style>
