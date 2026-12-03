import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react'
import ChatPane from '../ChatPane'
import { api, ApiError } from '../../api'
import type { SessionConnection, Listener, WsMessage } from '../../transport/SessionConnection'

// Issue #2490, ruling 7. A tester offering four pages had to press Stop to add each
// one, because the composer took one file and sent at once. These assert what reached
// `conn.send`, and how many times, since one message per set is the whole fix.

class FakeConn implements SessionConnection {
  sent: WsMessage[] = []
  private listeners = new Set<Listener>()
  connect(): void {}
  on(l: Listener): () => void {
    this.listeners.add(l)
    return () => this.listeners.delete(l)
  }
  send(obj: WsMessage): void {
    this.sent.push(obj)
  }
  close(): void {}
  emit(msg: WsMessage): void {
    act(() => {
      for (const l of this.listeners) l(msg)
    })
  }
}

function mount(): { conn: FakeConn; input: HTMLInputElement } {
  const conn = new FakeConn()
  const { container } = render(<ChatPane conn={conn} sessionId="sess_1" isNew={false} />)
  conn.emit({ type: 'status', state: 'chat_ready' })
  return { conn, input: container.querySelector('input[type="file"]') as HTMLInputElement }
}

const file = (name: string): File => new File(['x'], name, { type: 'image/jpeg' })

const pick = (input: HTMLInputElement, files: File[]): void => {
  fireEvent.change(input, { target: { files } })
}

beforeEach(() => {
  vi.restoreAllMocks()
  Element.prototype.scrollTo = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(cleanup)

describe('attaching files', () => {
  it('the file input allows several files', () => {
    expect(mount().input.multiple).toBe(true)
  })

  it('several files upload in order and send one message naming every path', async () => {
    const upload = vi
      .spyOn(api, 'uploadSessionFile')
      .mockImplementation(async (_id, f) => ({ path: `uploads/${f.name}`, sizeBytes: 1 }))
    const { conn, input } = mount()
    pick(input, [file('p1.jpg'), file('p2.jpg'), file('p3.jpg')])
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(upload.mock.calls.map(([, f]) => f.name)).toEqual(['p1.jpg', 'p2.jpg', 'p3.jpg'])
    expect(conn.sent[0]).toEqual({
      type: 'user_msg',
      text: "I've uploaded 3 files: `uploads/p1.jpg`, `uploads/p2.jpg`, `uploads/p3.jpg`. Please read them and use them in this research."
    })
  })

  it('one file keeps the single-file message', async () => {
    vi.spyOn(api, 'uploadSessionFile').mockResolvedValue({ path: 'uploads/p1.jpg', sizeBytes: 1 })
    const { conn, input } = mount()
    pick(input, [file('p1.jpg')])
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(conn.sent[0]).toEqual({
      type: 'user_msg',
      text: "I've uploaded a file to `uploads/p1.jpg`. Please read it and use it in this research."
    })
  })

  it('a failed file does not end the set, and the error names it', async () => {
    vi.spyOn(api, 'uploadSessionFile').mockImplementation(async (_id, f) => {
      if (f.name === 'p2.jpg') throw new ApiError(413, 'too large')
      return { path: `uploads/${f.name}`, sizeBytes: 1 }
    })
    const { conn, input } = mount()
    pick(input, [file('p1.jpg'), file('p2.jpg'), file('p3.jpg')])
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    const text = String(conn.sent[0].text)
    expect(text).toContain('`uploads/p1.jpg`')
    expect(text).toContain('`uploads/p3.jpg`')
    expect(text).not.toContain('p2.jpg')
    expect(await screen.findByText(/p2\.jpg: too large/)).toBeTruthy()
  })

  it('keeps a note typed while the set was uploading', async () => {
    let finish: (v: { path: string; sizeBytes: number }) => void = () => {}
    vi.spyOn(api, 'uploadSessionFile').mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const { conn, input } = mount()
    pick(input, [file('p1.jpg')])
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'the fourth page is torn' } })
    await act(async () => finish({ path: 'uploads/p1.jpg', sizeBytes: 1 }))
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(box.value).toBe('the fourth page is torn')
  })

  it('a typed message still clears the box', () => {
    const { conn } = mount()
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'find his parents' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(conn.sent).toHaveLength(1)
    expect(box.value).toBe('')
  })

  it('a set picked after the previous one was sent sends its own message', async () => {
    vi.spyOn(api, 'uploadSessionFile').mockImplementation(async (_id, f) => ({
      path: `uploads/${f.name}`,
      sizeBytes: 1
    }))
    const { conn, input } = mount()
    pick(input, [file('p1.jpg')])
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    pick(input, [file('p2.jpg')])
    await waitFor(() => expect(conn.sent).toHaveLength(2))
    expect(String(conn.sent[1].text)).toContain('`uploads/p2.jpg`')
  })

  it('sends nothing when no file landed', async () => {
    vi.spyOn(api, 'uploadSessionFile').mockRejectedValue(new ApiError(413, 'too large'))
    const { conn, input } = mount()
    pick(input, [file('p1.jpg')])
    expect(await screen.findByText(/p1\.jpg: too large/)).toBeTruthy()
    expect(conn.sent).toHaveLength(0)
  })
})

// Issue #4683. 📎 greyed out for the whole turn, which on the alpha is the whole job, and
// dropping or pasting a file did nothing. Six testers reported it.
describe('adding files while the agent works, and by drop or paste', () => {
  const attach = (): HTMLButtonElement =>
    screen.getByLabelText('Attach a document or image') as HTMLButtonElement
  const chatBody = (): HTMLElement => document.querySelector('.chatBody') as HTMLElement
  const uploadsTo = (): ReturnType<typeof vi.spyOn> =>
    vi
      .spyOn(api, 'uploadSessionFile')
      .mockImplementation(async (_id, f) => ({ path: `uploads/${f.name}`, sizeBytes: 1 }))

  it('📎 stays on while a turn runs, and a set picked then is sent', async () => {
    uploadsTo()
    const { conn, input } = mount()
    conn.emit({ type: 'status', state: 'turn_active' })
    expect(attach().disabled).toBe(false)
    pick(input, [file('p1.jpg')])
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(conn.sent[0]).toEqual({
      type: 'user_msg',
      text: "I've uploaded a file to `uploads/p1.jpg`. Please read it and use it in this research."
    })
    // Sent mid-turn, so the bubble says it is waiting rather than looking dropped.
    expect(screen.getByText('Waiting — sent, not yet picked up')).toBeTruthy()
  })

  it('a turn that starts while a set uploads still marks its message as waiting', async () => {
    let finish: () => void = () => {}
    vi.spyOn(api, 'uploadSessionFile').mockImplementation(
      (_id, f) => new Promise((resolve) => (finish = () => resolve({ path: `uploads/${f.name}`, sizeBytes: 1 })))
    )
    const { conn, input } = mount()
    pick(input, [file('p1.jpg')])
    conn.emit({ type: 'status', state: 'turn_active' })
    await act(async () => finish())
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(screen.getByText('Waiting — sent, not yet picked up')).toBeTruthy()
  })

  it('📎 stays on while a set uploads', async () => {
    vi.spyOn(api, 'uploadSessionFile').mockReturnValue(new Promise(() => {}))
    const { input } = mount()
    pick(input, [file('p1.jpg')])
    expect(attach().disabled).toBe(false)
  })

  it('📎 is off until the chat is connected', () => {
    const conn = new FakeConn()
    render(<ChatPane conn={conn} sessionId="sess_1" isNew={false} />)
    expect(attach().disabled).toBe(true)
  })

  it('files added while a set is still uploading join its one message', async () => {
    const finishers: Array<() => void> = []
    vi.spyOn(api, 'uploadSessionFile').mockImplementation(
      (_id, f) =>
        new Promise((resolve) => finishers.push(() => resolve({ path: `uploads/${f.name}`, sizeBytes: 1 })))
    )
    const { conn, input } = mount()
    pick(input, [file('p1.jpg')])
    await waitFor(() => expect(finishers).toHaveLength(1))
    fireEvent.drop(chatBody(), { dataTransfer: { files: [file('p2.jpg')], types: ['Files'] } })
    await act(async () => finishers[0]())
    await waitFor(() => expect(finishers).toHaveLength(2))
    expect(conn.sent).toHaveLength(0)
    await act(async () => finishers[1]())
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(conn.sent[0].text).toBe(
      "I've uploaded 2 files: `uploads/p1.jpg`, `uploads/p2.jpg`. Please read them and use them in this research."
    )
  })

  it('a file dropped on the chat uploads and is sent', async () => {
    const upload = uploadsTo()
    const { conn } = mount()
    fireEvent.drop(chatBody(), { dataTransfer: { files: [file('p1.jpg')], types: ['Files'] } })
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(upload).toHaveBeenCalledTimes(1)
    expect(String(conn.sent[0].text)).toContain('`uploads/p1.jpg`')
  })

  it('a file drag over the chat is accepted, a text drag is left alone', () => {
    mount()
    expect(fireEvent.dragOver(chatBody(), { dataTransfer: { types: ['Files'] } })).toBe(false)
    expect(fireEvent.dragOver(chatBody(), { dataTransfer: { types: ['text/plain'] } })).toBe(true)
  })

  it('a file dropped outside the chat does not open in the tab', () => {
    mount()
    const drop = fireEvent.drop(window, { dataTransfer: { files: [file('p1.jpg')], types: ['Files'] } })
    expect(drop).toBe(false)
  })

  it('a file dropped before the chat is connected uploads nothing and says why', async () => {
    const upload = uploadsTo()
    const conn = new FakeConn()
    render(<ChatPane conn={conn} sessionId="sess_1" isNew={false} />)
    fireEvent.drop(chatBody(), { dataTransfer: { files: [file('p1.jpg')], types: ['Files'] } })
    expect(await screen.findByText(/can't be added until the chat is connected/)).toBeTruthy()
    expect(upload).not.toHaveBeenCalled()
    expect(conn.sent).toHaveLength(0)
  })

  it('a file pasted into the box uploads and is sent', async () => {
    const upload = uploadsTo()
    const { conn } = mount()
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [file('p1.jpg')], getData: () => '' } })
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    expect(upload).toHaveBeenCalledTimes(1)
    expect(String(conn.sent[0].text)).toMatch(/`uploads\/pasted-\d+-\d+-p1\.jpg`/)
  })

  it('two pasted files of one name upload under two names', async () => {
    const upload = uploadsTo()
    const { conn } = mount()
    const box = screen.getByRole('textbox')
    fireEvent.paste(box, { clipboardData: { files: [file('image.png')], getData: () => '' } })
    await waitFor(() => expect(conn.sent).toHaveLength(1))
    fireEvent.paste(box, { clipboardData: { files: [file('image.png')], getData: () => '' } })
    await waitFor(() => expect(conn.sent).toHaveLength(2))
    const names = upload.mock.calls.map((c: unknown[]) => (c[1] as File).name)
    expect(names).toHaveLength(2)
    expect(names[0]).toMatch(/^pasted-\d+-\d+-image\.png$/)
    expect(names[0]).not.toBe(names[1])
  })

  it('a text paste uploads nothing', () => {
    const upload = uploadsTo()
    const { conn } = mount()
    const pasted = fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [], getData: () => 'born 1842' }
    })
    expect(pasted).toBe(true)
    expect(upload).not.toHaveBeenCalled()
    expect(conn.sent).toHaveLength(0)
  })

  it('cells copied from Excel paste as text, not as a picture of them', () => {
    // What Chrome on Windows hands a paste of two Excel rows (checked 2026-12-03).
    const upload = uploadsTo()
    const { conn } = mount()
    const pasted = fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file('image.png')], getData: () => 'John Smith\t1842\r\n' }
    })
    expect(pasted).toBe(true)
    expect(upload).not.toHaveBeenCalled()
    expect(conn.sent).toHaveLength(0)
  })

  it('a file pasted before the chat is connected uploads nothing and says why', async () => {
    const upload = uploadsTo()
    const conn = new FakeConn()
    render(<ChatPane conn={conn} sessionId="sess_1" isNew={false} />)
    fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [file('p1.jpg')], getData: () => '' } })
    expect(await screen.findByText(/can't be added until the chat is connected/)).toBeTruthy()
    expect(upload).not.toHaveBeenCalled()
  })
})
