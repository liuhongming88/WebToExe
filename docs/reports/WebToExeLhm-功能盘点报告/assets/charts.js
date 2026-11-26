(function () {
  var style = getComputedStyle(document.documentElement);
  var accent = style.getPropertyValue('--accent').trim() || '#00f3ff';
  var accent2 = style.getPropertyValue('--accent2').trim() || '#e879f9';
  var ink = style.getPropertyValue('--ink').trim() || '#dff6ff';
  var muted = style.getPropertyValue('--muted').trim() || '#86a9ba';
  var rule = style.getPropertyValue('--rule').trim() || 'rgba(0,243,255,0.18)';
  var bg2 = style.getPropertyValue('--bg2').trim() || '#0a111c';
  var ok = style.getPropertyValue('--ok').trim() || '#34f5c5';
  var warn = style.getPropertyValue('--warn').trim() || '#fbbf24';

  var baseText = { color: muted, fontSize: 11 };
  var grid = { left: 8, right: 24, top: 18, bottom: 8, containLabel: true };

  function axisCommon(extra) {
    var o = {
      axisLine: { lineStyle: { color: rule } },
      axisTick: { show: false },
      axisLabel: baseText,
      splitLine: { lineStyle: { color: 'rgba(0,243,255,0.07)' } }
    };
    if (extra) {
      for (var k in extra) o[k] = extra[k];
    }
    return o;
  }

  // --- 能力矩阵 ---
  var capEl = document.getElementById('chart-capability');
  if (capEl) {
    var cap = echarts.init(capEl, null, { renderer: 'svg' });
    var capNames = ['主脑工具', '内置技能', '扩展中心 Tab', '网关接口', '产物形态', '手机指令', '插件形态', '工作模式'];
    var capValues = [28, 9, 9, 9, 6, 6, 4, 3];
    cap.setOption({
      animation: false,
      grid: grid,
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, appendToBody: true },
      xAxis: axisCommon({ type: 'value', axisLabel: { color: muted, fontSize: 10 } }),
      yAxis: axisCommon({ type: 'category', data: capNames, axisLabel: { color: ink, fontSize: 11 } }),
      series: [{
        type: 'bar',
        data: capValues,
        barWidth: 14,
        itemStyle: {
          borderRadius: [0, 7, 7, 0],
          color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [
            { offset: 0, color: accent + '55' },
            { offset: 1, color: accent }
          ])
        },
        label: { show: true, position: 'right', color: accent, fontSize: 11, fontWeight: 700 }
      }]
    });
    window.addEventListener('resize', function () { cap.resize(); });
  }

  // --- 质量验证 ---
  var qEl = document.getElementById('chart-quality');
  if (qEl) {
    var q = echarts.init(qEl, null, { renderer: 'svg' });
    q.setOption({
      animation: false,
      grid: grid,
      legend: { top: 0, right: 0, textStyle: { color: muted, fontSize: 10 }, itemWidth: 12, itemHeight: 8 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, appendToBody: true },
      xAxis: axisCommon({ type: 'value', axisLabel: { color: muted, fontSize: 10 } }),
      yAxis: axisCommon({ type: 'category', data: ['前端', 'Rust'], axisLabel: { color: ink, fontSize: 12 } }),
      series: [
        {
          name: '用例通过',
          type: 'bar',
          barWidth: 16,
          data: [775, 638],
          itemStyle: { borderRadius: [0, 8, 8, 0], color: accent },
          label: { show: true, position: 'right', color: accent, fontSize: 11, fontWeight: 700 }
        },
        {
          name: '测试文件',
          type: 'bar',
          barWidth: 10,
          data: [69, 81],
          itemStyle: { borderRadius: [0, 6, 6, 0], color: accent2 + 'aa' },
          label: { show: true, position: 'right', color: accent2, fontSize: 10 }
        }
      ]
    });
    window.addEventListener('resize', function () { q.resize(); });
  }

  // --- 功能落地分布 ---
  var lEl = document.getElementById('chart-landing');
  if (lEl) {
    var l = echarts.init(lEl, null, { renderer: 'svg' });
    l.setOption({
      animation: false,
      tooltip: { trigger: 'item', appendToBody: true },
      legend: { bottom: 0, textStyle: { color: muted, fontSize: 10 }, itemWidth: 12, itemHeight: 8 },
      series: [{
        type: 'pie',
        radius: ['46%', '68%'],
        center: ['50%', '44%'],
        avoidLabelOverlap: true,
        itemStyle: { borderColor: bg2, borderWidth: 2 },
        label: { color: ink, fontSize: 11, formatter: '{b}\n{c} 项' },
        labelLine: { lineStyle: { color: rule } },
        data: [
          { value: 18, name: '完全通过', itemStyle: { color: ok } },
          { value: 6, name: '需真机 / 配置', itemStyle: { color: warn } },
          { value: 0, name: '未通过', itemStyle: { color: accent2 } }
        ]
      }]
    });
    window.addEventListener('resize', function () { l.resize(); });
  }

  // --- 代码规模 ---
  var sEl = document.getElementById('chart-scale');
  if (sEl) {
    var s = echarts.init(sEl, null, { renderer: 'svg' });
    s.setOption({
      animation: false,
      grid: { left: 8, right: 34, top: 20, bottom: 8, containLabel: true },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, appendToBody: true },
      xAxis: axisCommon({ type: 'value', axisLabel: { color: muted, fontSize: 10, formatter: function (v) { return v / 1000 + 'k'; } } }),
      yAxis: axisCommon({ type: 'category', data: ['Rust 81 个文件', '前端 120 个文件'], axisLabel: { color: ink, fontSize: 11 } }),
      series: [{
        type: 'bar',
        barWidth: 18,
        data: [
          { value: 54306, itemStyle: { color: accent2 + 'cc' } },
          { value: 46809, itemStyle: { color: accent } }
        ],
        itemStyle: { borderRadius: [0, 8, 8, 0] },
        label: {
          show: true, position: 'right', color: ink, fontSize: 11, fontWeight: 700,
          formatter: function (p) { return p.value.toLocaleString() + ' 行'; }
        }
      }]
    });
    window.addEventListener('resize', function () { s.resize(); });
  }
})();
