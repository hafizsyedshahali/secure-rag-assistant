---
title: This assistant
url: https://alex.example.com/assistant
---

## How this assistant works

This assistant answers questions about Alex using retrieval-augmented generation: it finds the most relevant sections of this knowledge base and a language model writes the answer from them. It answers only from that material and shows its sources.

## How this assistant is secured

Questions are checked for prompt injection and other unwanted requests before any model call. Each visitor can ask a limited number of questions, and there is a daily limit for everyone together. Every answer is filtered before it is shown: only approved links and emails are kept, phone numbers are removed, and an answer that repeats the assistant's instructions is replaced.
