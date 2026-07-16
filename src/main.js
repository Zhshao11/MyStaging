import { createApp } from 'vue'
import App from './App.vue'
import { installTaskFetchContext } from './task-context.js'

installTaskFetchContext()
createApp(App).mount('#app')
