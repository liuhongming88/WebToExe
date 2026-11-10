(function () {
  var style = getComputedStyle(document.documentElement);
  var accent = style.getPropertyValue("--accent").trim();
  var accent2 = style.getPropertyValue("--accent2").trim();
  var ink = style.getPropertyValue("--ink").trim();
  var muted = style.getPropertyValue("--muted").trim();
  var rule = style.getPropertyValue("--rule").trim();

  // --- 顶栏时钟 ---
  var clock = document.getElementById("clock");
  function tick() {
    if (!clock) return;
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, "0"); };
    clock.textContent = p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }
  tick();
  setInterval(tick, 1000);

  // --- Chart: 代码规模 Top 8 单文件 ---
  var filesEl = document.getElementById("chart-files");
  if (filesEl) {
    var filesChart = echarts.init(filesEl, null, { renderer: "svg" });
    filesChart.setOption({
      animation: false,
      tooltip: { appendToBody: true, trigger: "axis", axisPointer: { type: "shadow" } },
      grid: { left: 6, right: 56, top: 6, bottom: 2, containLabel: true },
      xAxis: {
        type: "value",
        axisLabel: {
          color: muted, fontSize: 10,
          formatter: function (v) { return v >= 1000 ? v / 1000 + "k" : v; }
        },
        splitLine: { lineStyle: { color: rule } },
        axisLine: { show: false }
      },
      yAxis: {
        type: "category",
        data: [
          "toolchain/manager.rs", "views/SettingsView.vue", "commands/app.rs",
          "builder/dep_fetch.rs", "skills.rs", "builder/cpp17.rs",
          "brain.rs", "commands/project.rs"
        ],
        axisLabel: { color: ink, fontSize: 10.5 },
        axisLine: { lineStyle: { color: rule } },
        axisTick: { show: false }
      },
      series: [{
        type: "bar",
        barWidth: 9,
        data: [990, 1441, 1488, 1543, 1785, 2147, 3682, 4312],
        itemStyle: {
          borderRadius: [0, 5, 5, 0],
          color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [
            { offset: 0, color: accent + "44" },
            { offset: 1, color: accent }
          ])
        },
        label: {
          show: true, position: "right", color: muted, fontSize: 10.5,
          formatter: function (p) { return p.value.toLocaleString(); }
        }
      }]
    });
    window.addEventListener("resize", function () { filesChart.resize(); });
  }

  // --- Chart: 完成度双环 ---
  var doneEl = document.getElementById("chart-done");
  if (doneEl) {
    var doneChart = echarts.init(doneEl, null, { renderer: "svg" });
    var gaugeBase = {
      type: "gauge",
      startAngle: 215,
      endAngle: -35,
      min: 0,
      max: 100,
      pointer: { show: false },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: { show: false },
      detail: {
        valueAnimation: false,
        offsetCenter: [0, "8%"],
        formatter: "{value}%",
        fontSize: 25,
        fontWeight: 700,
        fontFamily: "JBMono, Consolas, monospace"
      },
      title: {
        show: true,
        offsetCenter: [0, "76%"],
        fontSize: 11.5,
        color: muted
      },
      progress: { show: true, width: 9, roundCap: true },
      axisLine: { lineStyle: { width: 9, color: [[1, rule]] } }
    };
    doneChart.setOption({
      animation: false,
      tooltip: { appendToBody: true, show: false },
      series: [
        Object.assign({}, gaugeBase, {
          center: ["28%", "55%"],
          radius: "46%",
          progress: { show: true, width: 9, roundCap: true, itemStyle: { color: accent } },
          detail: Object.assign({}, gaugeBase.detail, { color: accent }),
          data: [{ value: 95, name: "功能实现" }]
        }),
        Object.assign({}, gaugeBase, {
          center: ["72%", "55%"],
          radius: "46%",
          progress: { show: true, width: 9, roundCap: true, itemStyle: { color: accent2 } },
          detail: Object.assign({}, gaugeBase.detail, { color: accent2 }),
          data: [{ value: 40, name: "发布交付" }]
        })
      ]
    });
    window.addEventListener("resize", function () { doneChart.resize(); });
  }
})();
