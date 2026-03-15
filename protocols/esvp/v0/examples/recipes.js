export const exampleRecipes = [
  {
    name: "happy-path",
    sessionId: "s-happy-001",
    target: "android_fake",
    steps: [
      { name: "launch", args: { appId: "com.entropy.demo" }, checkpointAfter: true },
      { name: "tap", args: { selector: "#search_input" } },
      { name: "type", args: { text: "entropy lab" }, checkpointAfter: true },
      { name: "tap", args: { selector: "#search_button" } },
      { name: "waitFor", args: { selector: "#result_1" }, checkpointAfter: true },
      { name: "screenshot", args: {} },
      { name: "getUITree", args: {} },
      { name: "tap", args: { selector: "#result_1" }, checkpointAfter: true },
      { name: "screenshot", args: {} }
    ]
  },
  {
    name: "search-flow",
    sessionId: "s-search-001",
    target: "android_fake",
    steps: [
      { name: "launch", args: { appId: "com.entropy.demo" } },
      { name: "tap", args: { x: 540, y: 420 } },
      { name: "type", args: { text: "poc" } },
      { name: "tap", args: { x: 920, y: 420 } },
      { name: "wait", args: { ms: 300 } },
      { name: "waitFor", args: { selector: "#result_2" }, checkpointAfter: true },
      { name: "tap", args: { selector: "#settings_button" } },
      { name: "tap", args: { selector: "#toggle_experimental" } },
      { name: "tap", args: { selector: "#save_settings" }, checkpointAfter: true },
      { name: "back", args: {} },
      { name: "home", args: {} },
      { name: "screenshot", args: {} }
    ]
  },
  {
    name: "failure-artifacts",
    sessionId: "s-fail-001",
    target: "android_fake",
    steps: [
      { name: "launch", args: { appId: "com.entropy.demo" }, checkpointAfter: true },
      { name: "waitFor", args: { selector: "#missing_button", timeoutMs: 500 } }
    ]
  }
];
