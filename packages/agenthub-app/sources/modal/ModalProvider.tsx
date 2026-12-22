import React, { createContext, useContext, useState, useCallback } from 'react';
import { ModalState, ModalConfig, ModalContextValue } from './types';
import { Modal } from './ModalManager';
import { BaseModal } from './components/BaseModal';
import { WebAlertModal } from './components/WebAlertModal';
import { WebPromptModal } from './components/WebPromptModal';
import { CustomModal } from './components/CustomModal';
import { useModalManagerInitializerEffect } from './modalInitialization';

const ModalContext = createContext<ModalContextValue | undefined>(undefined);

export function useModal() {
    const context = useContext(ModalContext);
    if (!context) {
        throw new Error('useModal must be used within a ModalProvider');
    }
    return context;
}

export function ModalProvider({ children }: { children: React.ReactNode }) {
    const [state, setState] = useState<ModalState>({
        modals: [],
    });

    const generateId = useCallback(() => {
        return Date.now().toString(36) + Math.random().toString(36).substr(2);
    }, []);

    // Event handlers can run twice before React commits the first close.
    const pending = React.useRef<ModalConfig[]>([]);
    const publish = useCallback((modals: ModalConfig[]) => {
        pending.current = modals;
        setState({ modals });
    }, []);

    const showModal = useCallback(
        (config: Omit<ModalConfig, 'id'>): string => {
            const next = { ...config, id: generateId() } as ModalConfig;
            const stack = [...pending.current];
            // Custom sheets can open nested dialogs. Queue standard dialogs above
            // the same sheet without interrupting the active text input.
            let index = stack.length;
            while (index > 0 && stack[index - 1].type !== 'custom') {
                const other = stack[--index];
                if (
                    next.type === 'alert' &&
                    other.type === 'alert' &&
                    next.title === other.title &&
                    next.message === other.message &&
                    next.buttons?.length === 1 &&
                    other.buttons?.length === 1 &&
                    !next.buttons[0].onPress &&
                    !other.buttons[0].onPress &&
                    next.buttons[0].text === other.buttons[0].text &&
                    next.buttons[0].style === other.buttons[0].style
                ) {
                    return other.id;
                }
            }
            stack.splice(index, 0, next);
            publish(stack);
            return next.id;
        },
        [generateId, publish],
    );

    const finish = useCallback(
        (id: string, result?: string | boolean | null) => {
            const modal = pending.current.find((item) => item.id === id);
            if (!modal) return false;
            publish(pending.current.filter((item) => item.id !== id));
            if (modal.type === 'confirm') Modal.resolveConfirm(id, result === true);
            if (modal.type === 'prompt') Modal.resolvePrompt(id, typeof result === 'string' ? result : null);
            return true;
        },
        [publish],
    );

    const hideModal = useCallback(
        (id: string) => {
            finish(id);
        },
        [finish],
    );
    const hideAllModals = useCallback(() => {
        const stack = pending.current;
        publish([]);
        for (const item of stack) {
            if (item.type === 'confirm') Modal.resolveConfirm(item.id, false);
            if (item.type === 'prompt') Modal.resolvePrompt(item.id, null);
        }
    }, [publish]);

    const dismissTopModal = useCallback(() => {
        const top = pending.current[pending.current.length - 1];
        return top ? finish(top.id) : false;
    }, [finish]);

    // Initialize ModalManager with functions
    useModalManagerInitializerEffect(() => {
        Modal.setFunctions(showModal, hideModal, hideAllModals);
    }, [showModal, hideModal, hideAllModals]);

    const contextValue: ModalContextValue = {
        state,
        showModal,
        hideModal,
        hideAllModals,
        dismissTopModal,
    };

    const currentModal = state.modals[state.modals.length - 1];

    return (
        <ModalContext.Provider value={contextValue}>
            {children}
            {currentModal &&
                (currentModal.type === 'custom' ? (
                    <CustomModal
                        key={currentModal.id}
                        config={currentModal}
                        onClose={() => hideModal(currentModal.id)}
                    />
                ) : (
                    <BaseModal
                        visible={true}
                        accessibilityLabel={currentModal.title}
                        onClose={() => hideModal(currentModal.id)}
                        closeOnBackdrop={false}
                        hasInput={currentModal.type === 'prompt'}
                    >
                        {currentModal.type === 'prompt' ? (
                            <WebPromptModal
                                key={currentModal.id}
                                config={currentModal}
                                onConfirm={(value) => finish(currentModal.id, value)}
                            />
                        ) : (
                            <WebAlertModal
                                key={currentModal.id}
                                config={currentModal}
                                onSelect={(index) => {
                                    if (finish(currentModal.id, index === 1) && currentModal.type === 'alert') {
                                        currentModal.buttons?.[index]?.onPress?.();
                                    }
                                }}
                            />
                        )}
                    </BaseModal>
                ))}
        </ModalContext.Provider>
    );
}
