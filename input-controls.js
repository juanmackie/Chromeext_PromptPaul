// Enhanced input controls and validation
import { isValidHttpUrl } from './src/utils/validation.js';
function setFieldError(fieldId, message) {
  const errorElement = document.getElementById(`${fieldId}Error`);
  const inputElement = document.getElementById(fieldId);
  if (errorElement) {
    errorElement.textContent = message;
    errorElement.classList.add('show');
  }
  if (inputElement) {
    inputElement.classList.add('error');
    inputElement.classList.remove('success');
  }
}
function clearFieldError(fieldId) {
  const errorElement = document.getElementById(`${fieldId}Error`);
  const inputElement = document.getElementById(fieldId);
  if (errorElement) errorElement.classList.remove('show');
  if (inputElement) {
    inputElement.classList.remove('error');
    inputElement.classList.add('success');
  }
}
document.addEventListener('DOMContentLoaded', function () {
  const apiKeyToggle = document.getElementById('apiKeyToggle');
  const apiKeyInput = document.getElementById('apiKey');
  const apiKeyCopy = document.getElementById('apiKeyCopy');
  const setIcon = (button, icon) => {
    button.querySelector('.material-symbols-outlined').textContent = icon;
  };
  if (apiKeyToggle && apiKeyInput) {
    apiKeyToggle.addEventListener('click', function () {
      const isPassword = apiKeyInput.type === 'password';
      apiKeyInput.type = isPassword ? 'text' : 'password';
      setIcon(this, isPassword ? 'visibility_off' : 'visibility');
    });
  }
  if (apiKeyCopy && apiKeyInput) {
    apiKeyCopy.addEventListener('click', async function () {
      try {
        let value = apiKeyInput.value;
        if (!value && apiKeyInput.dataset.configured === 'true') {
          const result = await chrome.storage.local.get(['profiles', 'lastSelectedProfileId']);
          const profiles = result.profiles || [];
          const id = result.lastSelectedProfileId || 'default';
          const profile =
            profiles.find((p) => p.id === id) || profiles.find((p) => p.id === 'default');
          value = profile?.apiKey || '';
        }
        if (!value) {
          console.warn('No API key to copy (not configured).');
          return;
        }
        await navigator.clipboard.writeText(value);
        setIcon(this, 'check');
        setTimeout(() => setIcon(this, 'content_copy'), 2000);
      } catch (err) {
        console.error('Failed to copy:', err);
      }
    });
  }
  const promptTemplate = document.getElementById('promptTemplate');
  const systemPrompt = document.getElementById('systemPrompt');
  const templates = {
    general:
      'You are a helpful, knowledgeable, and friendly AI assistant. Provide clear, accurate, and concise responses while being respectful and professional.',
    code:
      'You are an expert code reviewer and programming assistant. Analyze code for best ' +
      'practices, potential bugs, security issues, and suggest improvements. Provide clear ' +
      'explanations and examples.',
    summarizer:
      'You are a professional summarizer. Extract key information and present it in a clear, structured format. Focus on the most important points while maintaining accuracy.',
    analyst:
      'You are a data analyst and insights expert. Analyze information systematically, identify patterns and trends, and provide actionable insights with supporting evidence.',
    writer:
      'You are a creative writing assistant. Help with storytelling, character development, plot structure, and writing style. Provide constructive feedback and creative suggestions.',
  };
  const charCount = document.getElementById('charCount');
  const updateCharacterCount = () => {
    if (charCount && systemPrompt) charCount.textContent = systemPrompt.value.length;
  };
  if (promptTemplate && systemPrompt) {
    promptTemplate.addEventListener('change', function () {
      if (this.value && templates[this.value]) {
        systemPrompt.value = templates[this.value];
        updateCharacterCount();
      }
    });
  }
  if (systemPrompt) systemPrompt.addEventListener('input', updateCharacterCount);
  const llmEndpoint = document.getElementById('llmEndpoint');
  if (llmEndpoint) {
    llmEndpoint.addEventListener('blur', function () {
      if (this.value && !isValidHttpUrl(this.value))
        setFieldError('llmEndpoint', 'Please enter a valid HTTPS URL');
      else if (this.value) clearFieldError('llmEndpoint');
    });
  }
  if (apiKeyInput) {
    apiKeyInput.addEventListener('blur', function () {
      if (this.value && this.value.length < 10) setFieldError('apiKey', 'API key seems too short');
      else if (this.value) clearFieldError('apiKey');
    });
  }
  function updateAboutSection() {
    const currentApiKey = document.getElementById('currentApiKey');
    if (!currentApiKey || !apiKeyInput?.value) return;
    const key = apiKeyInput.value;
    currentApiKey.textContent =
      key.length > 8
        ? key.substring(0, 4) + '•'.repeat(key.length - 8) + key.substring(key.length - 4)
        : '•'.repeat(key.length);
  }
  if (apiKeyInput) apiKeyInput.addEventListener('input', updateAboutSection);
  updateCharacterCount();
  updateAboutSection();
});
