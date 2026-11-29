/**
 * MeowCad Solver - AI Toaster
 * Handles the display of AI answers in a premium in-page toast.
 */

import { isStealthModeActive, onStealthModeChange } from "./stealth-manager.js";

class MeowAiToaster {
    constructor() {
        this.instanceId = Math.random().toString(36).substr(2, 9);
        this.pendingToast = null;
        this.removeOld(); // Proactively remove any ghost toasts from previous frames
        this.injectStyles();
        this.loadPosition();
        this.listenForBroadcast();
        this.listenForStealth();
    }

    listenForStealth() {
        onStealthModeChange((enabled) => {
            this.applyStealthState(enabled);
        });
    }

    applyStealthState(enabled) {
        const target = this.getTargetDocument();
        const docs = target !== document ? [target, document] : [document];

        if (enabled) {
            docs.forEach(doc => {
                ['active-meow-toast', 'ai-inpage-answer'].forEach(id => {
                    const el = doc.getElementById(id);
                    if (el) el.style.setProperty('display', 'none', 'important');
                });
            });
            return;
        }

        // Stealth turned OFF: show pending toast if one arrived while hidden, otherwise unhide existing
        if (this.pendingToast) {
            const { title, content } = this.pendingToast;
            this.pendingToast = null;
            this.show(title, content);
            return;
        }

        docs.forEach(doc => {
            ['active-meow-toast', 'ai-inpage-answer'].forEach(id => {
                const el = doc.getElementById(id);
                if (el) el.style.removeProperty('display');
            });
        });
    }

    async checkStealthActive() {
        if (isStealthModeActive()) return true;
        try {
            const data = await chrome.storage.local.get(['stealthMode']);
            return !!data?.stealthMode;
        } catch (e) {
            return isStealthModeActive();
        }
    }

    listenForBroadcast() {
        chrome.runtime.onMessage.addListener((request) => {
            if (request.action === 'CLOSE_ALL_TOASTS' && request.instanceId !== this.instanceId) {
                // If someone else is showing a toast, remove any local toast & pending state we have
                this.pendingToast = null;
                const localOld = document.getElementById('active-meow-toast');
                if (localOld) localOld.remove();
                const localFallback = document.getElementById('ai-inpage-answer');
                if (localFallback) localFallback.remove();
            }
        });
    }

    getTargetDocument() {
        try {
            if (window.top && window.top.document) {
                window.top.document.body; // test access
                return window.top.document;
            }
        } catch (e) { }
        return document;
    }

    async loadPosition() {
        const data = await chrome.storage.local.get(['toasterPos']);
        this.savedPos = data.toasterPos || { top: '80px', left: 'auto', right: '24px', bottom: 'auto' };
        
        // Sanitize any poisoned negative positions from older versions
        if (this.savedPos.top && parseFloat(this.savedPos.top) < 0) {
            this.savedPos.top = '5px';
            chrome.storage.local.set({ toasterPos: this.savedPos });
        }
    }

    injectStyles() {
        const target = this.getTargetDocument();
        if (target.getElementById('meow-toaster-styles')) return;
        const style = target.createElement('style');
        style.id = 'meow-toaster-styles';
        style.textContent = `
            @keyframes meowFadeIn {
                from { opacity: 0; transform: translateY(-15px); }
                to { opacity: 1; transform: translateY(0); }
            }
            .meow-toast {
                position: fixed;
                width: 360px;
                background: rgba(15, 23, 42, 0.92);
                backdrop-filter: blur(16px);
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 18px;
                color: #f8fafc;
                padding: 20px;
                z-index: 999999;
                box-shadow: 0 16px 48px rgba(0,0,0,0.6);
                font-family: 'Inter', sans-serif;
                animation: meowFadeIn 0.3s ease;
            }
            .meow-toast-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin-bottom: 12px;
                font-size: 11px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.08em;
                color: #94a3b8;
                cursor: grab;
                user-select: none;
            }
            .meow-toast-header:active { cursor: grabbing; }
            .meow-toast-body {
                font-size: 13.5px;
                line-height: 1.6;
                color: #e2e8f0;
                user-select: text;
                max-height: 75vh;
                overflow-y: auto;
            }
            .meow-toast-body b {
                color: #a78bfa;
            }
            .meow-toast-close {
                cursor: pointer;
                opacity: 0.5;
                font-size: 14px;
                padding: 4px;
                transition: all 0.2s ease;
            }
            .meow-toast-close:hover { opacity: 1; color: #ef4444; }
        `;
        target.head.appendChild(style);
    }

    async show(title, content) {
        const target = this.getTargetDocument();

        // Broadcast to all frames to ensure local toasts are cleared
        chrome.runtime.sendMessage({
            type: 'CLOSE_ALL_TOASTS',
            action: 'CLOSE_ALL_TOASTS',
            instanceId: this.instanceId
        }).catch(() => { });

        // If Stealth Mode is active, suppress visual display until Stealth Mode is turned off
        if (await this.checkStealthActive()) {
            this.removeOld();
            this.pendingToast = { title, content };
            return;
        }

        this.pendingToast = null;
        this.removeOld();
        this.injectStyles(); // Ensure styles are in the target document
        await this.loadPosition();

        const toast = target.createElement('div');
        toast.className = 'meow-toast';
        toast.id = 'active-meow-toast';

        // Apply saved or default position
        Object.assign(toast.style, this.savedPos);

        // Basic markdown bold formatting
        const formattedContent = content
            .replace(/\*\*(.*?)\*\*/g, '<b>$1</b>')
            .replace(/\n/g, '<br>');

        toast.innerHTML = `
            <div class="meow-toast-header" id="meow-toast-header">
                <span>${title}</span>
                <span class="meow-toast-close" id="meow-toast-close">✕</span>
            </div>
            <div class="meow-toast-body">${formattedContent}</div>
        `;
        target.body.appendChild(toast);

        this.initDrag(toast);
        toast.querySelector('#meow-toast-close').onclick = (e) => {
            e.stopPropagation();
            this.removeOld();
        };
    }

    initDrag(el) {
        const target = this.getTargetDocument();
        const header = el.querySelector('#meow-toast-header');
        let isDragging = false;
        let startX, startY, initialLeft, initialTop;
        let overlay = null;

        const onMouseMove = (e) => {
            if (!isDragging) return;
            
            let left = initialLeft + (e.clientX - startX);
            let top = initialTop + (e.clientY - startY);

            // Boundary checks: Keep toast within viewport bounds
            const rect = el.getBoundingClientRect();
            const view = target.defaultView || window;
            const winW = view.innerWidth;
            const winH = view.innerHeight;

            if (left < 5) left = 5;
            if (left + rect.width > winW - 5) left = winW - rect.width - 5;
            
            if (top + rect.height > winH - 5) top = winH - rect.height - 5;
            // MUST be last: ensure the top is never negative, overriding the bottom check if toast is taller than screen
            if (top < 5) top = 5;

            el.style.left = `${left}px`;
            el.style.top = `${top}px`;
        };

        const onMouseUp = () => {
            if (!isDragging) return;
            isDragging = false;
            
            if (overlay) {
                overlay.remove();
                overlay = null;
            }

            el.style.opacity = '1';

            // Save final position to storage
            const finalPos = {
                top: el.style.top,
                left: el.style.left,
                right: 'auto',
                bottom: 'auto'
            };
            chrome.storage.local.set({ toasterPos: finalPos });
            this.savedPos = finalPos;

            target.removeEventListener('mousemove', onMouseMove);
            target.removeEventListener('mouseup', onMouseUp);
        };

        header.addEventListener('mousedown', (e) => {
            // Only allow dragging with left mouse button
            if (e.button !== 0) return;

            // Prevent drag if clicking the close button
            if (e.target.id === 'meow-toast-close' || e.target.closest('#meow-toast-close')) return;

            // Create invisible overlay to capture events even over iframes
            overlay = target.createElement('div');
            overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999998;cursor:grabbing;background:transparent;';
            target.body.appendChild(overlay);

            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;

            const rect = el.getBoundingClientRect();
            initialLeft = rect.left;
            initialTop = rect.top;

            el.style.bottom = 'auto';
            el.style.right = 'auto';
            el.style.margin = '0';
            el.style.opacity = '0.9';

            target.addEventListener('mousemove', onMouseMove);
            target.addEventListener('mouseup', onMouseUp);
            e.preventDefault();
        });
    }

    removeOld() {
        const target = this.getTargetDocument();

        // Remove active-meow-toast from target
        const old = target.getElementById('active-meow-toast');
        if (old) old.remove();

        // Also remove fallback from target
        const fallback = target.getElementById('ai-inpage-answer');
        if (fallback) fallback.remove();

        // If target is top, also check current frame just in case
        if (target !== document) {
            const localOld = document.getElementById('active-meow-toast');
            if (localOld) localOld.remove();
            const localFallback = document.getElementById('ai-inpage-answer');
            if (localFallback) localFallback.remove();
        }
    }
}

window.meowToaster = new MeowAiToaster();
