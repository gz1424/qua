/**
 * 闪卡的真机走查：写卡 → 复习 → 撤销 → 拖动、改大小、点空白 → 关掉重开，进度和窗口位置都还在。
 *
 * 单测管判据，这里管接线：角标数字由宿主进程数、复习记录真的落进 `qua.db`、
 * 重开后没打开过那篇笔记也看得到进度。先 `build:test` 与 `build:electron`，再
 * `node checks/probe-cards-electron.mjs`。
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// 末尾的反斜杠会吃掉命令行里的引号，Electron 就停在启动那一步
const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)))
const dir = mkdtempSync(join(tmpdir(), 'qua-cards-'))
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

let failed = 0
const check = (name, ok, got) => {
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `  ${JSON.stringify(got)}`}`)
}

async function start() {
  const app = await _electron.launch({ args: [ROOT, `--user-data-dir=${dir}`], env })
  const page = await app.firstWindow()
  page.on('pageerror', (e) => check('没有未捕获的错误', false, e.message))
  await page.waitForFunction(() => Boolean(window.__qua))
  return { app, page }
}

const invoke = (page, name, args = {}) => page.evaluate(([n, a]) => window.__qua.invoke(n, a), [name, args])
const front = (page) => page.evaluate(() => document.querySelector('.card-front')?.textContent.replace(/\u200b/g, '') ?? '')
const badge = (page) => page.evaluate(() => document.querySelector('.pin-btn[data-count]')?.dataset.count ?? '0')
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false)
const face = (page, want) => until(page, (w) => document.querySelector('.card-review')?.dataset.face === w, want)
const badgeIs = (page, want) => until(page, (w) => (document.querySelector('.pin-btn[data-count]')?.dataset.count ?? '0') === w, want)

const windowBox = (page) => page.locator('.card-window').boundingBox()
const near = (a, b) => a !== null && b !== null && ['x', 'y', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) <= 1)
const gone = (page) => until(page, () => document.querySelector('.card-veil') === null)
/** 等进场动画停下来再量，否则量到的是半路上的位置 */
const settled = (page) => until(page, () => document.querySelector('.card-window')?.getAnimations().length === 0)
async function drag(page, x, y, dx, dy) {
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + dx / 2, y + dy / 2)
  await page.mouse.move(x + dx, y + dy)
  await page.mouse.up()
}

/** 返回收尾时窗口在哪，重开之后拿来比 */
async function walkWindow(page) {
  await invoke(page, 'core.card/open')
  await settled(page)
  const a = await windowBox(page)
  await drag(page, a.x + a.width / 2, a.y + 20, -60, -40)
  const b = await windowBox(page)
  check('抓抬头能拖', near(b, { ...a, x: a.x - 60, y: a.y - 40 }), [a, b])
  await drag(page, b.x + b.width, b.y + b.height, -80, 30)
  const c = await windowBox(page)
  check('拖右下角改大小', near(c, { ...b, width: b.width - 80, height: b.height + 30 }), [b, c])
  await drag(page, c.x, c.y + c.height / 2, 50, 0)
  const d = await windowBox(page)
  check('拖左边，右边不动', near(d, { ...c, x: c.x + 50, width: c.width - 50 }), [c, d])

  await page.locator('.card-head-btn[data-act="option"]').click()
  await until(page, () => document.querySelector('.layer') !== null)
  await page.mouse.click(12, 300)
  await until(page, () => document.querySelector('.layer') === null)
  check('菜单开着点空白：只收菜单', (await page.locator('.card-window').count()) === 1)
  await drag(page, d.x + d.width / 2, d.y + d.height / 2, 12 - d.x - d.width / 2, 0)
  await page.waitForTimeout(300)
  check('从窗口里拖到外面松手：不关', (await page.locator('.card-window').count()) === 1)
  // 系统的拖窗区在页面收到事件之前就把鼠标吃掉，合成点击测不到，只能看有没有登记
  const region = await page.evaluate(() => getComputedStyle(document.querySelector('.card-veil')).getPropertyValue('-webkit-app-region'))
  check('压在顶栏上的部分不算拖窗区', region === 'no-drag', region)
  await page.mouse.click(12, 300)
  check('点空白处关闭', await gone(page))

  await invoke(page, 'core.card/open')
  await settled(page)
  check('再打开还在原处', near(await windowBox(page), d), [d, await windowBox(page)])
  const ms = await page.evaluate(
    () =>
      new Promise((done) => {
        const veil = document.querySelector('.card-veil')
        const t0 = performance.now()
        document.querySelector('.card-head-btn[data-act="close"]').click()
        const look = () => (veil.isConnected ? requestAnimationFrame(look) : done(Math.round(performance.now() - t0)))
        look()
      }),
  )
  check(`关闭用了 ${ms} 毫秒，没有等满兜底`, ms < 300, ms)
  // 偏好是攒一会儿才写盘的
  await page.waitForTimeout(1200)
  return d
}

const findDb = (at) =>
  readdirSync(at).flatMap((f) => {
    const p = join(at, f)
    try {
      return statSync(p).isDirectory() ? findDb(p) : f === 'qua.db' ? [p] : []
    } catch {
      return []
    }
  })

try {
  let { app, page } = await start()
  await invoke(page, 'core.page/create', { name: '走查' })
  await page.locator('#editor .blk[data-depth="1"] .blk-flow').last().click()
  await page.keyboard.type('光合作用在哪里进行 >>叶绿体')
  await page.keyboard.press('Enter')
  await page.keyboard.type('首都是{{北京}}')
  check('角标数得出两张', await badgeIs(page, '2'), await badge(page))

  await invoke(page, 'core.card/open')
  check('先看题，不露答案', (await face(page, 'question')) && (await front(page)) === '光合作用在哪里进行→', await front(page))
  await page.keyboard.press('Space')
  await face(page, 'answer')
  await page.keyboard.press('4')
  check('走到挖空那张', await until(page, () => document.querySelector('.card-front')?.textContent.startsWith('首都是') && document.querySelector('.card-front .card-slot') !== null), await front(page))
  await page.keyboard.press('z')
  check('撤销回到上一张的答案', (await face(page, 'answer')) && (await front(page)).endsWith('叶绿体'), await front(page))
  for (let i = 0; i < 2; i++) {
    if (i > 0) await page.keyboard.press('Space')
    await face(page, 'answer')
    await page.keyboard.press('4')
    await face(page, i === 0 ? 'question' : 'done')
  }
  check('复习完', await face(page, 'done'), await front(page))
  check('角标清零', await badgeIs(page, '0'), await badge(page))
  await page.keyboard.press('Escape')
  await gone(page)
  const placed = await walkWindow(page)
  await app.close()

  const db = new DatabaseSync(findDb(dir)[0], { readOnly: true })
  const rows = db.prepare("select value from BlockProperty where name = '_reviews'").all()
  db.close()
  check('库里恰好两条记录（撤销的那条没留下）', rows.length === 2, rows.length)

  ;({ app, page } = await start())
  await invoke(page, 'core.card/manage')
  await until(page, () => document.querySelectorAll('.card-row').length === 2)
  const due = await page.evaluate(() => [...document.querySelectorAll('.card-due-cell')].map((x) => x.textContent))
  check('重开后进度还在', due.length === 2 && due.every((x) => /天后/.test(x)), due)
  await settled(page)
  check('重开后窗口还在原处', near(await windowBox(page), placed), [placed, await windowBox(page)])
  await app.close()
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
console.log(failed === 0 ? '全部通过' : `${failed} 项没过`)
process.exit(failed === 0 ? 0 : 1)
