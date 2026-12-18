import { useCallback, useEffect, useRef, useState } from 'react'
import { Route, Routes } from 'react-router-dom'
import Avatar from './components/Avatar'
import AvatarMenuBar from './components/AvatarMenuBar'
import Chat from './components/Chat'
import ChatSidebar from './components/ChatSidebar'
import ResetPasswordDialog from './components/ResetPasswordDialog'
import VoiceNotice from './components/VoiceNotice'
import NamePrompt from './components/NamePrompt'
import Games from './pages/Games'
import Duels from './pages/Duels'
import { chat } from './lib/ai'
import { loadVoices, listen, speak, stopSpeaking } from './lib/speech'
import { nameSuggestionFor, resolveTeacherName, sanitizeTeacherName } from './lib/prompts'
import './App.css'
import {
  getCurrentUser,
  getSavedTeacherName,
  onAuthChange,
  onPasswordRecovery,
  saveTeacherName,
  signOut,
} from './lib/auth'
import {
  createConversation,
  listConversations,
  loadMessages,
  saveMessage,
} from './lib/history'
import { authLinkError, recoveryLinkInUrl } from './lib/supabase'
import { identifyUser, track } from './lib/analytics'

// Uzbek speech comes from the local model, which has only a female voice.
const voiceAvailable = (language, gender) => !(language === 'uz' && gender === 'male')

const LOCAL_NAME_KEY = 'teacherName'
const LANGUAGE_KEY = 'language'
const SIDEBAR_KEY = 'chatSidebarOpen'
const NARROW_SCREEN = '(max-width: 768px)'

const isNarrowScreen = () => typeof window !== 'undefined' && window.matchMedia(NARROW_SCREEN).matches

// Chat history starts open on wide screens (unless the person closed it) and
// closed on phones, where it slides over the page.
function readSidebarOpen() {
  if (isNarrowScreen()) return false
  try {
    return localStorage.getItem(SIDEBAR_KEY) !== '0'
  } catch {
    return true
  }
}

function writeSidebarOpen(open) {
  if (isNarrowScreen()) return
  try {
    localStorage.setItem(SIDEBAR_KEY, open ? '1' : '0')
  } catch {
    // Not persisted; the choice still applies for this visit.
  }
}

// The language the visitor last chose, so a reload doesn't reset it.
function readLanguage() {
  try {
    const saved = localStorage.getItem(LANGUAGE_KEY)
    return saved === 'uz' || saved === 'en' ? saved : 'en'
  } catch {
    return 'en'
  }
}

function writeLanguage(lang) {
  try {
    localStorage.setItem(LANGUAGE_KEY, lang)
  } catch {
    // Not persisted; the choice still applies for this visit.
  }
}

// Visitors who aren't signed in keep their chosen name in this browser only.
// Storage can be blocked (private windows), so failures fall back to the default.
function readLocalName() {
  try {
    return localStorage.getItem(LOCAL_NAME_KEY) ?? ''
  } catch {
    return ''
  }
}

function writeLocalName(name) {
  try {
    if (name) localStorage.setItem(LOCAL_NAME_KEY, name)
    else localStorage.removeItem(LOCAL_NAME_KEY)
  } catch {
    // Not persisted; the name still applies for this visit.
  }
}

function welcomeMessage(language) {
  return language === 'uz' ? 'UzAvatarga xush kelibsiz' : 'Welcome to UzAvatar'
}

export default function App() {
  const [language, setLanguage] = useState(readLanguage)
  const [voiceGender, setVoiceGender] = useState('male')
  const [localName, setLocalName] = useState(readLocalName)
  const [namePrompt, setNamePrompt] = useState(null)
  const [user, setUser] = useState(null)
  const [authOpen, setAuthOpen] = useState(false)
  const [conversationId, setConversationId] = useState(null)
  const [conversations, setConversations] = useState([])
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [listening, setListening] = useState(false)
  // Reading answers aloud starts off; the 🔊 button turns it on.
  const [autoSpeak, setAutoSpeak] = useState(false)
  const [activeTopic, setActiveTopic] = useState(null)
  const [lastModel, setLastModel] = useState(null)
  const [sidebarOpen, setSidebarOpen] = useState(readSidebarOpen)
  const [voiceNotice, setVoiceNotice] = useState(false)
  // Opening the password-reset email link lands here: ask for a new password.
  const [passwordReset, setPasswordReset] = useState(
    recoveryLinkInUrl || authLinkError ? { linkError: Boolean(authLinkError) } : null,
  )

  // Signed-in users carry their name in their account; visitors keep it locally.
  const teacherName = resolveTeacherName({
    customName: user ? getSavedTeacherName(user) : localName,
  })

  const welcome = useCallback(
    () => ({ role: 'assistant', content: welcomeMessage(language), welcome: true }),
    [language],
  )

  const stopSpeechRef = useRef(null)
  const recognitionRef = useRef(null)

  useEffect(() => {
    loadVoices()
  }, [])

  useEffect(() => {
    getCurrentUser().then(setUser)
    const unsubscribe = onAuthChange(setUser)
    return unsubscribe
  }, [])

  useEffect(() => onPasswordRecovery(() => setPasswordReset({ linkError: false })), [])

  useEffect(() => {
    identifyUser(user)
  }, [user])

  useEffect(() => {
    if (!user) {
      setConversations([])
      setConversationId(null)
      return
    }

    listConversations()
      .then(setConversations)
      .catch((err) => console.warn('Could not load conversations:', err))
  }, [user])

  useEffect(() => {
    setMessages([welcome()])
    setActiveTopic(null)
    // Only a language switch starts a fresh chat.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language])

  // When only the greeting is showing, keep it in step with the current name.
  // An ongoing conversation is left untouched.
  useEffect(() => {
    setMessages((prev) =>
      prev.length === 1 && prev[0].welcome ? [welcome()] : prev,
    )
  }, [welcome])

  const readAloud = useCallback(
    (text) => {
      // Uzbek speech has only a female voice for now; never fake the male one.
      if (!voiceAvailable(language, voiceGender)) return
      stopSpeaking()
      stopSpeechRef.current?.()

      stopSpeechRef.current = speak(
        text,
        language,
        voiceGender,
        () => setSpeaking(true),
        () => setSpeaking(false),
      )
    },
    [language, voiceGender],
  )

  const sendMessage = useCallback(
    async (text, topicId = activeTopic, source = 'typed') => {
      const trimmed = text.trim()
      if (!trimmed || loading) return

      const userMsg = { role: 'user', content: trimmed }
      const nextMessages = [...messages, userMsg]

      setMessages(nextMessages)
      setInput('')
      setLoading(true)

      // Analytics: counts and lengths only, never the question text.
      const questionNumber = nextMessages.filter((m) => m.role === 'user').length
      const analyticsBase = {
        language,
        source,
        topic_id: topicId ?? null,
        signed_in: Boolean(user),
        question_number: questionNumber,
      }
      track('question_asked', { ...analyticsBase, question_length: trimmed.length })
      const startedAt = performance.now()

      let convId = conversationId

      if (user && !convId) {
        try {
          const title = trimmed.length > 50 ? `${trimmed.slice(0, 50)}...` : trimmed
          const conv = await createConversation(user.id, title)
          convId = conv.id
          setConversationId(convId)
          setConversations((prev) => [conv, ...prev])
        } catch (err) {
          console.warn('Could not create conversation:', err)
        }
      }

      if (convId) {
        saveMessage(convId, 'user', trimmed).catch((err) =>
          console.warn('Could not save user message:', err),
        )
      }

      try {
        const { content, model } = await chat(nextMessages, language, topicId, teacherName)

        setMessages((prev) => [...prev, { role: 'assistant', content, model: model ?? null }])
        setLastModel(model ?? null)
        track('answer_received', {
          ...analyticsBase,
          model: model ?? null,
          latency_ms: Math.round(performance.now() - startedAt),
          answer_length: content?.length ?? 0,
        })

        if (convId) {
          saveMessage(convId, 'assistant', content).catch((err) =>
            console.warn('Could not save reply:', err),
          )
        }

        if (autoSpeak) readAloud(content)
      } catch (err) {
        track('answer_failed', {
          ...analyticsBase,
          latency_ms: Math.round(performance.now() - startedAt),
          error: String(err?.message ?? 'unknown').slice(0, 200),
        })
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            error: true,
            content:
              language === 'uz'
                ? `Xatolik yuz berdi: ${err.message}. Server ishlayotganini tekshiring.`
                : `Something went wrong: ${err.message}. Check that the server is running.`,
          },
        ])
      } finally {
        setLoading(false)
      }
    },
    [
      messages,
      loading,
      language,
      activeTopic,
      autoSpeak,
      readAloud,
      user,
      conversationId,
      teacherName,
    ],
  )

  const toggleSidebar = () => {
    setSidebarOpen((open) => {
      writeSidebarOpen(!open)
      return !open
    })
  }

  // On phones the sidebar covers the chat, so it closes after a choice.
  const closeSidebarOnPhone = () => {
    if (isNarrowScreen()) setSidebarOpen(false)
  }

  const handleSelectConversation = async (id) => {
    track('past_chat_opened', { language })
    stopSpeaking()
    closeSidebarOnPhone()
    setConversationId(id)

    try {
      const past = await loadMessages(id)

      setMessages(
        past.length
          ? past
          : [welcome()],
      )
    } catch (err) {
      console.warn('Could not load messages:', err)
    }
  }

  const handleNewChat = () => {
    track('new_chat_started', { language })
    stopSpeaking()
    closeSidebarOnPhone()
    setConversationId(null)
    setActiveTopic(null)
    setMessages([welcome()])
  }

  const handleSaveName = async (name) => {
    const clean = sanitizeTeacherName(name)
    if (user) {
      const updated = await saveTeacherName(clean)
      setUser(updated)
    } else {
      setLocalName(clean)
      writeLocalName(clean)
    }
  }

  // If sound is on and the new language/voice has no speech yet (Uzbek male),
  // turn sound off and explain why.
  const checkVoice = (lang, gender) => {
    if (autoSpeak && !voiceAvailable(lang, gender)) {
      stopSpeaking()
      stopSpeechRef.current?.()
      setAutoSpeak(false)
      setVoiceNotice(true)
    }
  }

  const handleVoiceGenderChange = (gender) => {
    if (gender !== voiceGender) track('voice_gender_changed', { gender, language })
    setVoiceGender(gender)
    checkVoice(language, gender)
    const suggestion = nameSuggestionFor(gender, teacherName)
    if (suggestion) setNamePrompt({ gender, suggestion })
  }

  // The voice setting stays the same across languages, so the avatar keeps
  // its gender and name when switching. Uzbek speech currently has only a
  // female voice, so sound can't be turned on for "Erkak" in Uzbek.
  const handleLanguageChange = (lang) => {
    if (lang !== language) track('language_changed', { from: language, to: lang })
    setLanguage(lang)
    writeLanguage(lang)
    checkVoice(lang, voiceGender)
  }

  const handleToggleSpeak = () => {
    if (!autoSpeak && !voiceAvailable(language, voiceGender)) {
      track('voice_unavailable_shown', { language, gender: voiceGender })
      setVoiceNotice(true)
      return
    }
    track('voice_toggled', { enabled: !autoSpeak, language, gender: voiceGender })
    if (autoSpeak) {
      stopSpeaking()
      stopSpeechRef.current?.()
    }
    setAutoSpeak((v) => !v)
  }

  const handleTopic = (topic) => {
    setActiveTopic(topic.id)
    track('topic_selected', { topic_id: topic.id, language })

    const prompt = language === 'uz' ? topic.promptUz : topic.promptEn
    sendMessage(prompt, topic.id, 'topic')
  }

  // 👍/👎 on an answer. Only the rating and context are sent, not the text.
  const handleFeedback = (index, rating) => {
    const msg = messages[index]
    if (!msg || msg.role !== 'assistant' || msg.feedback) return
    track('answer_feedback', {
      rating,
      language,
      model: msg.model ?? null,
      topic_id: activeTopic ?? null,
      answer_number: messages.slice(0, index + 1).filter((m) => m.role === 'assistant' && !m.welcome).length,
      signed_in: Boolean(user),
    })
    setMessages((prev) => prev.map((m, i) => (i === index ? { ...m, feedback: rating } : m)))
  }

  const handleMic = () => {
    if (listening) {
      recognitionRef.current?.stop()
      return
    }

    stopSpeaking()
    setSpeaking(false)

    const recognition = listen(
      language,
      (transcript) => setInput(transcript),
      () => setListening(false),
    )

    track('mic_used', { language, supported: Boolean(recognition) })

    if (!recognition) {
      alert(
        language === 'uz'
          ? 'Brauzeringiz ovozni tanishni qo\'llab-quvvatlamaydi. Chrome yoki Edge sinab ko\'ring.'
          : 'Voice input is not supported in this browser. Try Chrome or Edge.',
      )
      return
    }

    recognitionRef.current = recognition
    setListening(true)
  }

  const home = (
    <div className="app">
      <AvatarMenuBar
        language={language}
        onLanguageChange={handleLanguageChange}
        voiceGender={voiceGender}
        onVoiceGenderChange={handleVoiceGenderChange}
        user={user}
        teacherName={teacherName}
        savedName={user ? getSavedTeacherName(user) : localName}
        onSaveName={handleSaveName}
        authOpen={authOpen}
        onToggleAuth={() => setAuthOpen((v) => !v)}
        onSignOut={async () => {
          await signOut()
          setAuthOpen(false)
        }}
        sidebarAvailable={Boolean(user)}
        sidebarOpen={Boolean(user) && sidebarOpen}
        onToggleSidebar={toggleSidebar}
        autoSpeak={autoSpeak}
        onToggleSpeak={handleToggleSpeak}
        onTopicSelect={handleTopic}
        topicsDisabled={loading}
        lastModel={lastModel}
      />

      <main className={`main-layout ${user && sidebarOpen ? 'with-sidebar' : ''}`}>
        {user && sidebarOpen && (
          <>
            <ChatSidebar
              language={language}
              conversations={conversations}
              conversationId={conversationId}
              onSelect={handleSelectConversation}
              onNewChat={handleNewChat}
              onClose={toggleSidebar}
            />
            <button
              type="button"
              className="sidebar-backdrop"
              onClick={toggleSidebar}
              aria-label={language === 'uz' ? 'Suhbatlar tarixini yopish' : 'Close chat history'}
            />
          </>
        )}

        <section className="avatar-column" aria-label="Teacher avatar">
          <Avatar
            speaking={speaking}
            listening={listening}
            language={language}
            name={teacherName}
            portrait={voiceGender}
          />
        </section>

        <Chat
          messages={messages}
          input={input}
          onInputChange={setInput}
          onSubmit={() => sendMessage(input)}
          onMic={handleMic}
          listening={listening}
          loading={loading}
          language={language}
          teacherName={teacherName}
          onFeedback={handleFeedback}
        />
      </main>

      {voiceNotice && (
        <VoiceNotice
          onClose={() => setVoiceNotice(false)}
          onUseFemale={() => {
            setVoiceNotice(false)
            handleVoiceGenderChange('female')
            setAutoSpeak(true)
          }}
        />
      )}

      {passwordReset && (
        <ResetPasswordDialog
          language={language}
          linkError={passwordReset.linkError}
          onDone={() => setPasswordReset(null)}
        />
      )}

      {namePrompt && (
        <NamePrompt
          language={language}
          currentName={teacherName}
          suggestion={namePrompt.suggestion}
          gender={namePrompt.gender}
          onConfirm={async (name) => {
            await handleSaveName(name)
            setNamePrompt(null)
          }}
          onKeep={() => setNamePrompt(null)}
        />
      )}

    </div>
  )

  return (
    <Routes>
      <Route path="/" element={home} />
      <Route path="/games" element={<Games language={language} />} />
      <Route path="/games/duels" element={<Duels language={language} />} />
    </Routes>
  )
}