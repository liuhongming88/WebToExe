import { createRouter, createWebHashHistory } from "vue-router";
import MainLayout from "./components/layout/MainLayout.vue";
import SettingsView from "./views/SettingsView.vue";

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: "/", name: "workspace", component: MainLayout },
    { path: "/settings", name: "settings", component: SettingsView },
  ],
});

export default router;
