import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * ci.yml の「同じ tree で成功済みの job を省略する」判定を、step の実 shell で固定する。
 * 誤って true になると未検証のコードが CI を素通りするため、失敗時・他リポジトリ・
 * 期限切れ・再実行のすべてで false（= 実行する）に倒れることを確認する。
 */
const lines = readFileSync('.github/workflows/ci.yml', 'utf8').split('\n')
const stepIndex = lines.findIndex((line) => line.trim() === '- name: Look up jobs already verified for this tree')
const runIndex = lines.findIndex((line, i) => i > stepIndex && line.trim() === 'run: |')
const indent = lines[runIndex + 1].search(/\S/)
const endIndex = lines.findIndex((line, i) => i > runIndex && line.trim() !== '' && line.search(/\S/) < indent)
const script = lines.slice(runIndex + 1, endIndex).map((line) => line.slice(indent)).join('\n')

const TREE = 'a'.repeat(40)
const REPO_ID = 42
const dir = mkdtempSync(join(tmpdir(), 'twica-ci-verified-'))
const output = join(dir, 'output')
const response = join(dir, 'response.json')

function stub(name: string, body: string) {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}
stub('git', `echo ${TREE}`)
// test job の記録を問い合わせたときだけ用意した応答を返し、他の job は記録なしにする。
stub(
  'gh',
  `[ -n "$GH_FAIL" ] && exit 1
case "$2" in
  "repos/o/r/actions/artifacts?name=ci-ok-test-${TREE}&per_page=100") cat "${response}" ;;
  *) echo '{"artifacts":[]}' ;;
esac`,
)

afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(() => writeFileSync(output, ''))

function lookup(artifacts: unknown[], env: Record<string, string> = {}) {
  writeFileSync(response, JSON.stringify({ artifacts }))
  execFileSync('bash', ['-e', '-c', script], {
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      REPO: 'o/r',
      REPO_ID: String(REPO_ID),
      RUN_ATTEMPT: '1',
      GH_FAIL: '',
      ...env,
    },
    stdio: 'pipe',
  })
  return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')))
}

const record = (expired: boolean, repo: number) => ({ expired, workflow_run: { head_repository_id: repo } })
const none = { tree: TREE, test: 'false', build: 'false', postgres: 'false', i18n: 'false' }

describe('ci.yml: 検証済み tree の判定', () => {
  it('記録がある job だけを検証済みにする', () => {
    expect(lookup([record(false, REPO_ID)])).toEqual({ ...none, test: 'true' })
  })

  it.each([
    ['記録が無い', [], {}],
    ['期限切れ', [record(true, REPO_ID)], {}],
    ['fork の run が作った', [record(false, 999)], {}],
    ['API が失敗した', [record(false, REPO_ID)], { GH_FAIL: '1' }],
    ['手動の再実行', [record(false, REPO_ID)], { RUN_ATTEMPT: '2' }],
  ])('%s場合は省略しない', (_name, artifacts, env) => {
    expect(lookup(artifacts, env as Record<string, string>)).toEqual(none)
  })
})
