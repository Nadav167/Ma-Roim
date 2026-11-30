// Firebase for Ma Roim, bundled into one plain script (vendor/firebase.js) that sets window.fb.
// Built with: npx esbuild firebase.entry.js (firebase 11.10.0) --bundle --minify --format=iife --outfile=firebase.js
// Only what the site uses: email/password accounts and Firestore Lite (plain requests, no live listeners).
import { initializeApp } from "firebase/app";
import {
  initializeAuth, browserLocalPersistence, indexedDBLocalPersistence, onAuthStateChanged,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, sendPasswordResetEmail,
} from "firebase/auth";
import {
  getFirestore, doc, getDoc, setDoc, deleteDoc, collection, getDocs, writeBatch, serverTimestamp, query, orderBy,
} from "firebase/firestore/lite";
window.fb = {
  initializeApp, initializeAuth, browserLocalPersistence, indexedDBLocalPersistence, onAuthStateChanged,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, sendPasswordResetEmail,
  getFirestore, doc, getDoc, setDoc, deleteDoc, collection, getDocs, writeBatch, serverTimestamp, query, orderBy,
};
